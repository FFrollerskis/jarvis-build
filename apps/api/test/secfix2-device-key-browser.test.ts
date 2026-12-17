import { spawn, type ChildProcess } from "node:child_process";
import { createPrivateKey, randomBytes, sign as nodeSign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDeviceProofMessage } from "@jarvis/contracts";
import { createEnrollmentTicket, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-SECFIX2 (F4-4, F1-5): EKTE nettleser (Chromium via Playwright) mot EKTE `main.ts` + ekte Postgres. Her bevises det en vm-test ikke kan: at nettleserens `crypto.subtle.exportKey` faktisk kaster for den lagrede nøkkelen, at en eldre
 * nøkkel i `localStorage` flyttes med uendret offentlig nøkkel og at oppføringen er borte etterpå, at innlogging og tale-bevis virker mot den ekte tjeneren, at feil i lagringen gir en synlig melding uten tap av enheten, og at CSP-en
 * faktisk blokkerer tilkobling til en vilkårlig verts port 3020 (og slipper gjennom sidens egen vert og eierens konfigurerte vert).
 *
 * Kjører kun der en Chromium-binær finnes (`/opt/pw-browsers/chromium` i utviklingsmiljøet, eller `JARVIS_TEST_CHROMIUM_PATH`); CI-bildet har ingen nettleser og hopper over (samme mønster som `apps/browser-gateway/test/engine-egress.test.ts`).
 * `JARVIS_REQUIRE_BROWSER_TESTS=1` gjør manglende Chromium til en FEIL i stedet for en hoppet test. Playwright er en avhengighet av `apps/browser-gateway` (egen prosess), ikke av `apps/api`: den lastes derfra, aldri importert statisk.
 */
const CHROMIUM = process.env["JARVIS_TEST_CHROMIUM_PATH"] ?? "/opt/pw-browsers/chromium";
const hasChromium = existsSync(CHROMIUM);
const requireBrowser = process.env["JARVIS_REQUIRE_BROWSER_TESTS"] === "1";

const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_sf2b_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const GATEWAY_HOST = "voice.sf2b.example:3020";

// ---- minimale typer for det vi bruker av Playwright (pakken er ikke en avhengighet av apps/api, og DOM-typer finnes ikke her) ----
interface PwResponse { url(): string; status(): number }
interface PwRequest { url(): string; method(): string; postData(): string | null; frame(): { url(): string } }
interface PwFrame { url(): string; evaluate<R>(script: string): Promise<R> }
interface PwLocator { isVisible(): Promise<boolean>; getAttribute(name: string): Promise<string | null>; textContent(): Promise<string | null>; count(): Promise<number> }
interface PwPage {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  reload(options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  evaluate<R>(script: string): Promise<R>;
  frames(): PwFrame[];
  waitForResponse(predicate: (response: PwResponse) => boolean, options?: { timeout?: number }): Promise<PwResponse>;
  waitForFunction(script: string, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  locator(selector: string): PwLocator;
  on(event: "console", handler: (message: { text(): string }) => void): void;
  on(event: "response", handler: (response: PwResponse) => void): void;
  on(event: "request", handler: (request: PwRequest) => void): void;
  on(event: "pageerror", handler: (error: Error) => void): void;
}
interface PwContext { newPage(): Promise<PwPage>; addInitScript(script: { content: string }): Promise<void>; close(): Promise<void> }
interface PwBrowser { newContext(): Promise<PwContext>; close(): Promise<void> }
interface PwModule { chromium: { launch(options: { headless: boolean; chromiumSandbox: boolean; executablePath: string; args: string[] }): Promise<PwBrowser> } }

const playwright = (): PwModule => createRequire(fileURLToPath(new URL("../../browser-gateway/package.json", import.meta.url)))("playwright") as PwModule;

// ---- skript som kjøres I nettleseren (strenger: ingen DOM-typer, ingen transpilerte hjelpefunksjoner) ----
/** Leser den lagrede enhetsnøkkelposten uten å opprette databasen, og prøver å eksportere privatnøkkelen i alle tre formater. */
const READ_KEY_RECORD = `(async () => {
  const dbs = await indexedDB.databases();
  if (!dbs.some((d) => d.name === "jarvis-device-key")) return null;
  const record = await new Promise((resolve, reject) => {
    const open = indexedDB.open("jarvis-device-key", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const get = db.transaction("keys", "readonly").objectStore("keys").get("device");
      get.onsuccess = () => { db.close(); resolve(get.result); };
      get.onerror = () => reject(get.error);
    };
  });
  if (!record) return null;
  const exportAttempts = {};
  for (const format of ["jwk", "pkcs8", "raw"]) {
    try { await crypto.subtle.exportKey(format, record.privateKey); exportAttempts[format] = "exported"; } catch (e) { exportAttempts[format] = e.name; }
  }
  return { extractable: record.privateKey.extractable, type: record.privateKey.type, usages: record.privateKey.usages, algorithm: record.privateKey.algorithm.name, publicKeyPem: record.publicKeyPem, migrated_from: record.migrated_from === undefined ? null : record.migrated_from, exportAttempts };
})()`;

const STORAGE_STATE = `(() => ({ deviceId: localStorage.getItem("jarvis.deviceid"), legacy: localStorage.getItem("jarvis.devicekey"), keys: Object.keys(localStorage).sort() }))()`;

/**
 * Innlogging og step-up fra selve siden, med den lagrede (ikke-eksporterbare) nøkkelen: et `web`-grant (enhetssignert) skal passere step-up-porten på en eier-rute, mens et `voice`-grant fra SAMME enhet skal nektes av den.
 * Ruten `/owner-controls/connector-credentials` med handlingen `set_connector_credential` krever step-up (porten kjører FØR verktøyet), så et avslag fra porten er `step_up_required`; et grant som passerer porten får et annet
 * svar fra verktøyet (parametrene er bevisst tomme, så ingenting utføres).
 */
const STEP_UP_PROBE = `(async () => {
  const owner = JSON.parse(document.querySelector('meta[name="jarvis-owner"]').content);
  const id = localStorage.getItem("jarvis.deviceid");
  const key = await JarvisDeviceKey.loadOrCreate();
  const post = async (path, body) => { const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const identity = { person_id: owner.person_id, tenant_id: owner.tenant_id, device_id: id, memory_space: "personal" };
  const web = await post("/session/authorize", { ...identity, channel: "web", device_proof: await JarvisDeviceKey.signChallenge(key.privateKey, id, "session") });
  const voice = await post("/voice/session/authorize", { ...identity, device_proof: await JarvisDeviceKey.signChallenge(key.privateKey, id, "voice_session") });
  const probe = (grant) => post("/owner-controls/connector-credentials", { grant_token: grant.body.grant.grant_token, action: "set_connector_credential", parameters: {} });
  const webStep = await probe(web);
  const voiceStep = await probe(voice);
  return {
    web: { authorize: web.status, strength: web.body.grant.auth_strength, channel: web.body.grant.channel, step: webStep.status, error: webStep.body.error },
    voice: { authorize: voice.status, strength: voice.body.grant.auth_strength, step: voiceStep.status, error: voiceStep.body.error, reason: voiceStep.body.reason }
  };
})()`;

interface StepUpProbeResult {
  web: { authorize: number; strength: string; channel: string; step: number; error: string | undefined };
  voice: { authorize: number; strength: string; step: number; error: string | undefined; reason: string | undefined };
}
/** Nettleserens grants: `web` er enhetssignert og passerer step-up; `voice` er også signert, men kanalen (som taleautoriseringen setter på serversiden og ikke ekkoer i svaret) kan aldri oppfylle step-up: avslaget navngir kanalen. */
function expectStepUpWorks(result: StepUpProbeResult): void {
  expect(result.web).toMatchObject({ authorize: 200, strength: "signed", channel: "web" });
  // Step-up-porten slipper web-grantet gjennom til verktøyporten (som avslår de tomme parameterne med `tool_denied`); porten selv svarer aldri `step_up_required` til en signert web-kanal.
  expect([undefined, "tool_denied"], "web-grantet passerer step-up-porten").toContain(result.web.error);
  expect(result.web.step).not.toBe(404);
  expect(result.voice).toMatchObject({ authorize: 200, strength: "signed", step: 403, error: "step_up_required" });
  expect(result.voice.reason).toContain("channel_voice_not_allowed");
}

/** Lager en eldre nøkkel PRESIST slik forrige sideversjon gjorde: eksporterbar Ed25519, JWK i localStorage `jarvis.devicekey`, enhets-id i `jarvis.deviceid`. Returnerer den offentlige nøkkelen som PEM. */
const seedLegacyKey = (deviceId: string): string => `(async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  let bin = "";
  for (const b of spki) bin += String.fromCharCode(b);
  const pem = "-----BEGIN PUBLIC KEY-----\\n" + btoa(bin).match(/.{1,64}/g).join("\\n") + "\\n-----END PUBLIC KEY-----\\n";
  localStorage.setItem("jarvis.devicekey", JSON.stringify(jwk));
  localStorage.setItem("jarvis.deviceid", ${JSON.stringify(deviceId)});
  return { pem, jwk };
})()`;

/** Samler CSP-brudd (`securitypolicyviolation`) fra første øyeblikk i hver side. */
const COLLECT_CSP_VIOLATIONS = `window.__cspViolations = [];
document.addEventListener("securitypolicyviolation", (e) => { window.__cspViolations.push({ directive: e.effectiveDirective, blocked: e.blockedURI }); });`;

/** Forsøker en WebSocket-tilkobling og venter på utfallet (CSP-blokkering og avvist tilkobling gir begge `error`; skillet er bruddet i `__cspViolations`). */
const tryWebSocket = (url: string): string => `new Promise((resolve) => {
  let ws;
  try { ws = new WebSocket(${JSON.stringify(url)}); } catch (e) { resolve("throw:" + e.name); return; }
  const done = (r) => { try { ws.close(); } catch (e) { /* allerede lukket */ } resolve(r); };
  ws.onerror = () => done("error");
  ws.onopen = () => done("open");
  setTimeout(() => done("timeout"), 5000);
})`;

let stopPg: (() => Promise<void>) | undefined;
let pgInstance: InstanceType<typeof EmbeddedPostgres>;
let pgPort = 0;
const children: ChildProcess[] = [];

async function freePort(): Promise<string> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const chosen = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(String(chosen)));
    });
  });
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  });
}

interface World {
  readonly tenant: string;
  readonly person: string;
  readonly baseUrl: string;
  readonly port: string;
  readonly admin: pg.Pool;
  readonly child: ChildProcess;
}

/** Én ekte api-prosess (`main.ts`) med egen database. Autentiseringsrutene har en per-IP-grense (30 per minutt): hver verden holder seg godt under, og verdenene deler ikke prosess. */
async function bootWorld(group: string): Promise<World> {
  const db = `jarvis_sf2b_${group}`;
  const tenant = `tenant-sf2b-${group}`;
  const person = `person-sf2b-${group}`;
  await pgInstance.createDatabase(db);
  const admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: db, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${tenant}','Browser','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${person}','Browser') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${person}','${tenant}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf2b','${tenant}','personal') ON CONFLICT DO NOTHING;
  `);
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(pgPort),
    JARVIS_DB_NAME: db,
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: tenant,
    JARVIS_OWNER_PERSON_ID: person,
    JARVIS_OWNER_NAME: "Browser",
    JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
    JARVIS_VOICE_GATEWAY_HOSTS: GATEWAY_HOST,
    JARVIS_API_PORT: port
  };
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-sf2b-"));
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  const onData = (buf: Buffer): void => {
    log += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code;
  });
  const t0 = Date.now();
  while (!log.includes("jarvis-api listening") && exited === undefined && Date.now() - t0 < 150_000) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!log.includes("jarvis-api listening")) throw new Error(`api startet ikke (exit ${String(exited)}):\n${log.slice(-2500)}`);
  return { tenant, person, baseUrl: `http://127.0.0.1:${port}`, port, admin, child };
}

async function shutdown(w: World | undefined): Promise<void> {
  if (w === undefined) return;
  await killAndWait(w.child);
  await w.admin.end();
}

async function storedKey(w: World, deviceId: string): Promise<string | null> {
  const res = await w.admin.query("SELECT public_key_pem FROM devices WHERE device_id = $1", [deviceId]);
  return res.rowCount === 0 ? null : (res.rows[0].public_key_pem as string | null);
}

/** Spor av hva siden gjorde (nettverkssvar, konsoll, sidefeil): følger med i feilmeldingen når en venting går ut, så en rød test viser årsaken. */
const traces = new WeakMap<PwPage, string[]>();
function trace(page: PwPage): string[] {
  const lines: string[] = [];
  traces.set(page, lines);
  page.on("response", (r) => lines.push(`${r.status()} ${r.url().replace(/\?.*$/, "")}`));
  page.on("console", (m) => lines.push(`console: ${m.text().slice(0, 300)}`));
  page.on("pageerror", (e) => lines.push(`pageerror: ${e.message.slice(0, 300)}`));
  return lines;
}

/** Poller til betingelsen er sann (eller tidsavbrudd): for hendelser nettleseren utløser selv. */
async function until(condition: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const t0 = Date.now();
  while (!condition()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`tidsavbrudd: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Utfordringene sidene ber om (rammens sti og formålet i forespørselen), samlet fra nettleserens forespørsler fra første øyeblikk. */
function collectChallenges(page: PwPage): Array<{ frame: string; purpose: string | null }> {
  const seen: Array<{ frame: string; purpose: string | null }> = [];
  page.on("request", (rq) => {
    if (rq.method() !== "POST" || !rq.url().endsWith("/devices/challenge")) return;
    let purpose: string | null = null;
    try { purpose = (JSON.parse(rq.postData() ?? "{}") as { purpose?: string }).purpose ?? null; } catch { purpose = "<unparseable>"; }
    seen.push({ frame: new URL(rq.frame().url()).pathname, purpose });
  });
  return seen;
}

async function authorizedOk(page: PwPage): Promise<PwResponse> {
  try {
    return await page.waitForResponse((r) => r.url().endsWith("/session/authorize") && r.status() === 200, { timeout: 60_000 });
  } catch (err) {
    throw new Error(`${(err as Error).message}\nSpor:\n${(traces.get(page) ?? []).join("\n")}`);
  }
}

describe.skipIf(!hasChromium && !requireBrowser)("EKTE Chromium: enhetsnøkkelen er ikke-eksporterbar, flyttes uten tap, og beviset virker mot ekte main.ts", () => {
  let browser: PwBrowser;
  let world1: World;
  let world2: World;
  let world3: World;
  let world4: World;

  beforeAll(async () => {
    if (!hasChromium) throw new Error(`JARVIS_REQUIRE_BROWSER_TESTS=1, men ingen Chromium på ${CHROMIUM} (sett JARVIS_TEST_CHROMIUM_PATH)`);
    const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf2b-"));
    const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
      identity: { user: "postgres", password: PG_PW, database: "postgres" }
    });
    stopPg = leased.stop;
    pgPort = leased.port;
    pgInstance = leased.postgres;
    const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
    bootstrap.on("error", () => undefined);
    await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
    await bootstrap.end();
    world1 = await bootWorld("one");
    world2 = await bootWorld("two");
    world3 = await bootWorld("three");
    world4 = await bootWorld("four");
    // `--no-proxy-server`: ingen sandkasse-proxy mellom nettleseren og 127.0.0.1; DNS gir umiddelbar feil for alt unntatt loopback (CSP-sjekken under skal aldri vente på nettverket).
    // `--use-fake-ui-for-media-stream` og `--use-fake-device-for-media-stream`: taleflaten kan startes uten ekte mikrofon (nettleserens falske lydenhet), så beviset for formålet `voice_session` kan observeres.
    browser = await playwright().chromium.launch({ headless: true, chromiumSandbox: false, executablePath: CHROMIUM, args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
  }, 600_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await shutdown(world1);
    await shutdown(world2);
    await shutdown(world3);
    await shutdown(world4);
    for (const c of children) await killAndWait(c);
    await stopPg?.();
  }, 180_000);

  describe("første gangs innrullering med eierens billett (verden 1)", () => {
    let context: PwContext;
    let page: PwPage;
    let pageTrace: string[] = [];
    let deviceId = "";

    beforeAll(async () => {
      context = await browser.newContext();
      await context.addInitScript({ content: COLLECT_CSP_VIOLATIONS });
      page = await context.newPage();
      pageTrace = trace(page);
      const ticket = await createEnrollmentTicket(world1.admin, { tenant_id: world1.tenant, person_id: world1.person, device_kind: "web_browser" });
      const authorized = authorizedOk(page);
      await page.goto(`${world1.baseUrl}/control?enroll=${ticket.ticket}`, { waitUntil: "load" });
      await authorized;
      deviceId = (await page.evaluate<{ deviceId: string }>(STORAGE_STATE)).deviceId;
    }, 180_000);

    afterAll(async () => context?.close(), 60_000);

    it("siden innrulleres og logger inn (/session/authorize 200) uten CSP-brudd: de innsatte nonce-skriptene kjører, og stedfortrederen er borte", async () => {
      expect(deviceId).toMatch(/^web-/);
      expect(await page.evaluate<boolean>(`typeof JarvisDeviceKey === "object" && typeof JarvisDeviceProof === "object"`)).toBe(true);
      expect(await page.evaluate<unknown[]>(`window.__cspViolations`)).toEqual([]);
      expect(pageTrace.filter((t) => /Content Security Policy|Refused to/i.test(t))).toEqual([]);
      expect(await page.locator("#device-key-notice").count()).toBe(0);
    });

    it("nøkkelen ligger i IndexedDB som en IKKE-eksporterbar CryptoKey, og crypto.subtle.exportKey kaster InvalidAccessError i alle formater", async () => {
      const record = await page.evaluate<{ extractable: boolean; type: string; usages: string[]; algorithm: string; publicKeyPem: string; migrated_from: string | null; exportAttempts: Record<string, string> } | null>(READ_KEY_RECORD);
      expect(record).not.toBeNull();
      expect(record).toMatchObject({ extractable: false, type: "private", usages: ["sign"], algorithm: "Ed25519", migrated_from: null });
      expect(record?.exportAttempts).toEqual({ jwk: "InvalidAccessError", pkcs8: "InvalidAccessError", raw: "InvalidAccessError" });
    });

    it("localStorage inneholder ingen nøkkel (kun enhets-id), og serveren kjenner enheten med NØYAKTIG den offentlige nøkkelen siden lagret", async () => {
      const state = await page.evaluate<{ legacy: string | null; keys: string[] }>(STORAGE_STATE);
      expect(state.legacy).toBeNull();
      expect(state.keys).toEqual(["jarvis.deviceid"]);
      const record = await page.evaluate<{ publicKeyPem: string }>(READ_KEY_RECORD);
      expect(await storedKey(world1, deviceId)).toBe(record.publicKeyPem);
      const audit = await world1.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'device.enrolled' AND device_id = $2", [world1.tenant, deviceId]);
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].payload).toMatchObject({ authorizing_device_id: null });
    });

    it("tale-beviset (formål voice_session) fra nettleseren godtas av /voice/session/authorize, mens et bevis for et ANNET formål og den rå challengen nektes", async () => {
      const voice = await page.evaluate<{ status: number; ok: unknown }>(`(async () => {
        const owner = JSON.parse(document.querySelector('meta[name="jarvis-owner"]').content);
        const id = localStorage.getItem("jarvis.deviceid");
        const key = await JarvisDeviceKey.loadOrCreate();
        const post = async (path, body) => { const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
        const identity = { person_id: owner.person_id, tenant_id: owner.tenant_id, device_id: id, memory_space: "personal" };
        const voiceProof = await JarvisDeviceKey.signChallenge(key.privateKey, id, "voice_session");
        const voiceRes = await post("/voice/session/authorize", { ...identity, device_proof: voiceProof });
        // Et sesjonsbevis (formål session) presentert for tale: nektes (kryss-formål).
        const sessionProof = await JarvisDeviceKey.signChallenge(key.privateKey, id, "session");
        const crossRes = await post("/voice/session/authorize", { ...identity, device_proof: sessionProof });
        // Den rå challengen signert (gammel klient): nektes.
        const issued = await post("/devices/challenge", { device_id: id, purpose: "session" });
        const rawSig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, new TextEncoder().encode(issued.body.challenge)))));
        const rawRes = await post("/session/authorize", { ...identity, channel: "web", device_proof: { challenge: issued.body.challenge, signature: rawSig } });
        return { status: voiceRes.status, ok: voiceRes.body.ok, grant: typeof (voiceRes.body.grant || {}).grant_token, crossStatus: crossRes.status, rawStatus: rawRes.status, rawReason: rawRes.body.reason };
      })()`);
      expect(voice).toMatchObject({ status: 200, ok: true, grant: "string", crossStatus: 403, rawStatus: 403, rawReason: "device_proof_invalid" });
    });

    it("innlogging + step-up: web-grantet fra siden (enhetssignert, ikke-eksporterbar nøkkel) passerer step-up-porten på en eier-rute, mens tale-grantet fra SAMME enhet nektes av den", async () => {
      expectStepUpWorks(await page.evaluate<StepUpProbeResult>(STEP_UP_PROBE));
    });

    it("CSP i en ekte nettleser: tilkobling til en vilkårlig vert (fetch og WebSocket) og til feil port blokkeres; sidens egen vert og den konfigurerte verten på 3020 slippes gjennom", async () => {
      const outcome = await page.evaluate<{ results: Record<string, string>; fetchOther: string; fetchSelf: number; violations: Array<{ directive: string; blocked: string }> }>(`(async () => {
        const results = {};
        results.evil = await ${tryWebSocket("ws://evil.sf2b.example:3020/")};
        results.wrongPort = await ${tryWebSocket("ws://127.0.0.1:3021/")};
        results.ownHost = await ${tryWebSocket("ws://127.0.0.1:3020/")};
        results.configured = await ${tryWebSocket(`ws://${GATEWAY_HOST}/`)};
        let fetchOther = "ok";
        try { await fetch("http://evil.sf2b.example:3020/x"); } catch (e) { fetchOther = e.name; }
        const self = await fetch("/live");
        await new Promise((r) => setTimeout(r, 300));
        return { results, fetchOther, fetchSelf: self.status, violations: window.__cspViolations };
      })()`);
      const blocked = outcome.violations.map((v) => `${v.directive} ${new URL(v.blocked).origin}`).sort();
      expect(blocked).toEqual([
        "connect-src http://evil.sf2b.example:3020",
        "connect-src ws://127.0.0.1:3021",
        "connect-src ws://evil.sf2b.example:3020"
      ]);
      expect(outcome.fetchOther).toBe("TypeError");
      expect(outcome.fetchSelf).toBe(200);
      // Egen vert og konfigurert vert: tilkoblingen feiler på nettverket (ingen lytter / ukjent vert), men er IKKE blokkert av CSP.
      expect(["error", "timeout"]).toContain(outcome.results["ownHost"]);
      expect(["error", "timeout"]).toContain(outcome.results["configured"]);
    });
  });

  describe("en eldre nøkkel i localStorage flyttes (verden 2)", () => {
    it("flytting: samme offentlige nøkkel, ikke-eksporterbar, localStorage-oppføringen BORTE, innlogging uten ny innrullering, og samme nøkkel etter omlasting", async () => {
      const context = await browser.newContext();
      await context.addInitScript({ content: COLLECT_CSP_VIOLATIONS });
      try {
        const page = await context.newPage();
        trace(page);
        const deviceId = "web-sf2b-migrate";
        await page.goto(`${world2.baseUrl}/live`, { waitUntil: "load" });
        const legacy = await page.evaluate<{ pem: string }>(seedLegacyKey(deviceId));
        // Eieren har allerede denne enheten innrullert (slik en eksisterende bruker har det): serveren kjenner den gamle offentlige nøkkelen.
        await world2.admin.query(
          "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'web_browser', 'trusted_provisioning')",
          [deviceId, world2.tenant, world2.person, legacy.pem]
        );
        const authorized = authorizedOk(page);
        await page.goto(`${world2.baseUrl}/control`, { waitUntil: "load" });
        await authorized;

        const record = await page.evaluate<{ extractable: boolean; publicKeyPem: string; migrated_from: string | null; exportAttempts: Record<string, string> } | null>(READ_KEY_RECORD);
        expect(record).toMatchObject({ extractable: false, publicKeyPem: legacy.pem, migrated_from: "localStorage" });
        expect(record?.exportAttempts).toEqual({ jwk: "InvalidAccessError", pkcs8: "InvalidAccessError", raw: "InvalidAccessError" });
        const state = await page.evaluate<{ legacy: string | null; keys: string[] }>(STORAGE_STATE);
        expect(state.legacy).toBeNull();
        expect(state.keys).toEqual(["jarvis.deviceid"]);
        expect(await page.locator("#device-key-notice").count()).toBe(0);
        // Serveren fikk aldri en ny nøkkel eller en ny innrullering: raden er uendret og ingen revisjonsrad er skrevet for innrullering.
        expect(await storedKey(world2, deviceId)).toBe(legacy.pem);
        const enrolled = await world2.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND device_id = $2 AND type IN ('device.enrolled', 'device.enrollment_denied')", [world2.tenant, deviceId]);
        expect(enrolled.rows[0].n).toBe(0);
        expect(await page.evaluate<unknown[]>(`window.__cspViolations`)).toEqual([]);
        // Den flyttede nøkkelen oppfyller step-up som før (samme offentlige nøkkel, ingen ny innrullering).
        expectStepUpWorks(await page.evaluate<StepUpProbeResult>(STEP_UP_PROBE));

        // Omlasting: samme (nå beskyttede) nøkkel logger inn igjen; ingenting å flytte.
        const again = authorizedOk(page);
        await page.reload({ waitUntil: "load" });
        await again;
        const after = await page.evaluate<{ publicKeyPem: string; migrated_from: string | null }>(READ_KEY_RECORD);
        expect(after.publicKeyPem).toBe(legacy.pem);
        expect((await page.evaluate<{ legacy: string | null }>(STORAGE_STATE)).legacy).toBeNull();
      } finally {
        await context.close();
      }
    }, 180_000);

    it("feil under flyttingen (IndexedDB nekter skriving): den eldre nøkkelen BEHOLDES urørt, innloggingen virker som før, og siden viser en tydelig melding", async () => {
      const context = await browser.newContext();
      // Skrivefeil i IndexedDB (kvote) injisert FØR sidens skript: `add` kaster.
      await context.addInitScript({
        content: `${COLLECT_CSP_VIOLATIONS}
          if (location.pathname === "/control") {
            IDBObjectStore.prototype.add = function () { throw new DOMException("kvote", "QuotaExceededError"); };
          }`
      });
      try {
        const page = await context.newPage();
        trace(page);
        const deviceId = "web-sf2b-quota";
        await page.goto(`${world2.baseUrl}/live`, { waitUntil: "load" });
        const legacy = await page.evaluate<{ pem: string; jwk: unknown }>(seedLegacyKey(deviceId));
        await world2.admin.query(
          "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'web_browser', 'trusted_provisioning')",
          [deviceId, world2.tenant, world2.person, legacy.pem]
        );
        const authorized = authorizedOk(page);
        await page.goto(`${world2.baseUrl}/control`, { waitUntil: "load" });
        await authorized; // den gamle oppførselen virker: innlogging med den gamle nøkkelen
        const banner = page.locator("#device-key-notice");
        expect(await banner.count()).toBe(1);
        expect(await banner.getAttribute("role")).toBe("alert");
        expect(await banner.isVisible()).toBe(true);
        expect(await banner.textContent()).toContain("kunne ikke flyttes");
        const state = await page.evaluate<{ legacy: string | null }>(STORAGE_STATE);
        expect(JSON.parse(state.legacy as string)).toEqual(legacy.jwk); // urørt
        expect(await page.evaluate<unknown>(READ_KEY_RECORD)).toBeNull(); // ingen halvferdig post
        expect(await storedKey(world2, deviceId)).toBe(legacy.pem);
      } finally {
        await context.close();
      }
    }, 180_000);

    it("IndexedDB finnes ikke og ingen eldre nøkkel: ingen nøkkel lages noe sted, og siden viser tydelig melding (ingen innlogging, ingen eksporterbar reservenøkkel)", async () => {
      const context = await browser.newContext();
      await context.addInitScript({
        content: `${COLLECT_CSP_VIOLATIONS}
          Object.defineProperty(window, "indexedDB", { configurable: true, get() { return undefined; } });`
      });
      try {
        const page = await context.newPage();
        trace(page);
        await page.goto(`${world2.baseUrl}/control`, { waitUntil: "load" });
        await page.waitForFunction(`document.getElementById("device-key-notice") !== null`, undefined, { timeout: 30_000 });
        const banner = page.locator("#device-key-notice");
        expect(await banner.getAttribute("role")).toBe("alert");
        expect(await banner.textContent()).toContain("IndexedDB");
        const state = await page.evaluate<{ legacy: string | null; keys: string[] }>(STORAGE_STATE);
        expect(state.legacy).toBeNull();
        expect(state.keys).not.toContain("jarvis.devicekey");
        // Ingen utfordring ble hentet og ingen nøkkel finnes: siden kom aldri så langt som til et bevis.
        expect(await page.evaluate<number>(`performance.getEntriesByType("resource").filter((r) => r.name.includes("/devices/")).length`)).toBe(0);
      } finally {
        await context.close();
      }
    }, 120_000);
  });

  describe("en enhet kan ikke bytte nøkkel uten eierens billett (verden 3)", () => {
    it("et `enroll`-bevis fra sidens egen nøkkel for en annen nøkkel på enhetens EGEN rad avslås (403 enrollment_ticket_required): raden og eierens nøkkel er urørt og den andre nøkkelen gir ingen økt; samme bevisform oppretter derimot en NY rad", async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        trace(page);
        const ticket = await createEnrollmentTicket(world3.admin, { tenant_id: world3.tenant, person_id: world3.person, device_kind: "web_browser" });
        const authorized = authorizedOk(page);
        await page.goto(`${world3.baseUrl}/control?enroll=${ticket.ticket}`, { waitUntil: "load" });
        await authorized;
        const deviceId = (await page.evaluate<{ deviceId: string }>(STORAGE_STATE)).deviceId;
        const before = await storedKey(world3, deviceId);
        expect(before).not.toBeNull();

        const outcome = await page.evaluate<{ own: { status: number; body: Record<string, unknown> }; fresh: { status: number; body: Record<string, unknown> }; freshId: string; ownJwk: Record<string, string>; freshJwk: Record<string, string> }>(`(async () => {
          const owner = JSON.parse(document.querySelector('meta[name="jarvis-owner"]').content);
          const id = localStorage.getItem("jarvis.deviceid");
          const key = await JarvisDeviceKey.loadOrCreate();
          const hex = (buf) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
          const otherKey = async () => {
            const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
            const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
            return { pair, pem: await JarvisDeviceKey.publicKeyPem(pair.publicKey), digest: hex(await crypto.subtle.digest("SHA-256", spki)) };
          };
          const vouch = async (targetId, other) => {
            const proof = await JarvisDeviceKey.signChallenge(key.privateKey, id, "enroll", other.digest);
            const body = { tenant_id: owner.tenant_id, person_id: owner.person_id, device: { device_id: targetId, public_key_pem: other.pem }, enrollment: { kind: "device_proof", authorizing_device_id: id, challenge: proof.challenge, signature: proof.signature } };
            const res = await fetch("/devices/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
            return { status: res.status, body: await res.json() };
          };
          const a = await otherKey();
          const b = await otherKey();
          const freshId = "web-sf2b-new-" + Math.random().toString(36).slice(2, 8);
          const own = await vouch(id, a);
          const fresh = await vouch(freshId, b);
          return { own, fresh, freshId, ownJwk: await crypto.subtle.exportKey("jwk", a.pair.privateKey), freshJwk: await crypto.subtle.exportKey("jwk", b.pair.privateKey) };
        })()`);

        expect(outcome.own.status).toBe(403);
        expect(outcome.own.body).toEqual({ ok: false, reason: "enrollment_ticket_required" });
        expect(await storedKey(world3, deviceId)).toBe(before);
        // Samme bevisform for en NY enhetsrad er gyldig (kontroll: avslaget over skyldes regelen, ikke et ødelagt bevis).
        expect(outcome.fresh.status).toBe(200);
        expect(outcome.fresh.body).toMatchObject({ ok: true, rotated: false });
        expect(await storedKey(world3, outcome.freshId)).not.toBeNull();

        const post = async (path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
          const r = await fetch(`${world3.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
          return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
        };
        const sessionWith = async (id: string, jwk: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> => {
          const issued = await post("/devices/challenge", { device_id: id, purpose: "session" });
          const message = buildDeviceProofMessage({ purpose: "session", challenge: issued.body["challenge"] as string });
          const signature = nodeSign(null, Buffer.from(message, "utf8"), createPrivateKey({ key: jwk as never, format: "jwk" })).toString("base64");
          return post("/session/authorize", { channel: "web", person_id: world3.person, tenant_id: world3.tenant, device_id: id, memory_space: "personal", device_proof: { challenge: issued.body["challenge"], signature } });
        };
        // Den andre nøkkelen gir ingen økt for enhetens rad; eierens egen nøkkel (i IndexedDB) gir fortsatt innlogging.
        const other = await sessionWith(deviceId, outcome.ownJwk);
        expect(other.status).toBe(403);
        expect(other.body["reason"]).toBe("device_proof_invalid");
        const ownSession = await page.evaluate<number>(`(async () => {
          const owner = JSON.parse(document.querySelector('meta[name="jarvis-owner"]').content);
          const id = localStorage.getItem("jarvis.deviceid");
          const key = await JarvisDeviceKey.loadOrCreate();
          const proof = await JarvisDeviceKey.signChallenge(key.privateKey, id, "session");
          const res = await fetch("/session/authorize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: "web", person_id: owner.person_id, tenant_id: owner.tenant_id, device_id: id, memory_space: "personal", device_proof: proof }) });
          return res.status;
        })()`);
        expect(ownSession).toBe(200);

        // Revisjonen: kun den opprinnelige billett-innrullingen står som innrullet for raden; avslaget er skrevet og bærer bare fingeravtrykk (aldri nøkkeltekst).
        const enrolled = await world3.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'device.enrolled' AND device_id = $2", [world3.tenant, deviceId]);
        expect(enrolled.rows[0].n).toBe(1);
        const denied = await world3.admin.query("SELECT reason, payload FROM audit_events WHERE tenant_id = $1 AND type = 'device.enrollment_denied' AND device_id = $2", [world3.tenant, deviceId]);
        expect(denied.rows).toHaveLength(1);
        expect(denied.rows[0].reason).toBe("enrollment_ticket_required");
        expect(denied.rows[0].payload).toMatchObject({ authorizing_device_id: deviceId });
        expect(JSON.stringify(denied.rows[0].payload)).not.toContain("BEGIN PUBLIC KEY");
      } finally {
        await context.close();
      }
    }, 180_000);
  });

  describe("hver side ber om beviset for SITT formål, og bare sidene som bærer nøkkelen har skriptet (verden 4)", () => {
    const HAS_SCRIPT = `typeof JarvisDeviceKey === "object" && typeof JarvisDeviceProof === "object"`;

    it("kommandoskallet (/): chat og oversikt ber om `session`, de tre rammene har nøkkelskriptet, og skallet selv har det IKKE", async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const challenges = collectChallenges(page);
        await page.goto(`${world4.baseUrl}/`, { waitUntil: "load" });
        await until(() => challenges.some((c) => c.frame === "/chat") && challenges.some((c) => c.frame === "/dashboard"), `utfordringer fra chat og oversikt: ${JSON.stringify(challenges)}`);
        for (const c of challenges) expect(c, JSON.stringify(challenges)).toMatchObject({ purpose: c.frame === "/voice" ? "voice_session" : "session" });
        expect(new Set(challenges.map((c) => c.frame))).toEqual(new Set(["/chat", "/dashboard"]));
        expect(await page.evaluate<string>(`typeof JarvisDeviceKey`)).toBe("undefined");
        const frames = page.frames().filter((f) => f.url() !== "about:blank" && new URL(f.url()).pathname !== "/");
        expect(frames.map((f) => new URL(f.url()).pathname).sort()).toEqual(["/chat", "/dashboard", "/voice"]);
        for (const f of frames) expect(await f.evaluate<boolean>(HAS_SCRIPT), new URL(f.url()).pathname).toBe(true);
      } finally {
        await context.close();
      }
    }, 180_000);

    it("kontrollsenteret (/control): ber om `session` og har nøkkelskriptet", async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const challenges = collectChallenges(page);
        await page.goto(`${world4.baseUrl}/control`, { waitUntil: "load" });
        await until(() => challenges.length > 0, "utfordring fra kontrollsenteret");
        expect(challenges).toEqual([{ frame: "/control", purpose: "session" }]);
        expect(await page.evaluate<boolean>(HAS_SCRIPT)).toBe(true);
      } finally {
        await context.close();
      }
    }, 120_000);

    it("taleflaten (/voice): «Start samtale» (nettleserens falske lydenhet) ber om `voice_session`, og siden har nøkkelskriptet", async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const lines = trace(page);
        const challenges = collectChallenges(page);
        await page.goto(`${world4.baseUrl}/voice`, { waitUntil: "load" });
        expect(await page.evaluate<boolean>(HAS_SCRIPT)).toBe(true);
        await page.evaluate(`document.getElementById("big-btn").click()`);
        try {
          await until(() => challenges.length > 0, "utfordring fra taleflaten", 30_000);
        } catch (err) {
          throw new Error(`${(err as Error).message}\nSpor:\n${lines.join("\n")}`);
        }
        expect(challenges).toEqual([{ frame: "/voice", purpose: "voice_session" }]);
      } finally {
        await context.close();
      }
    }, 120_000);
  });

  it("kontrollprøve: samme nøkkelgenerering UTEN skriptet (slik gamle sider gjorde) gir en eksporterbar nøkkel, så testene over faktisk måler noe", async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${world2.baseUrl}/live`, { waitUntil: "load" });
      const old = await page.evaluate<{ exported: boolean }>(`(async () => {
        const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
        const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
        return { exported: typeof jwk.d === "string" && jwk.d.length > 10 };
      })()`);
      expect(old.exported).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);
});
