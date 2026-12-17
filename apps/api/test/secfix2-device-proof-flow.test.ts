import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEVICE_PROOF_PURPOSES, deviceKeyDigestFromPem, signDeviceProof, type DeviceProofPurpose } from "@jarvis/contracts";
import { createEnrollmentTicket, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-SECFIX2 (F1-5, F10-1, F10-4): FLYTTEST av det formålsbundne enhetsbeviset gjennom EKTE `main.ts` (egen prosess, ekte Postgres, ekte HTTP) i begge kanalbindingsmodusene (`observe` er standard, `enforce` er målet).
 * Bevist her, kun gjennom de ekte rutene:
 *   B  positiv vei for ALLE tre formål: `session` (`/session/authorize`), `voice_session` (`/voice/session/authorize`), `enroll` (`/devices/register`: ny enhet med riktig nøkkelbinding); enhetens EGEN rad kan ikke re-nøkles med et bevis alene (B4).
 *   C  kryss-formål (alle seks skeve par), den rå challenge-signaturen (gammel klient), feil nøkkelbinding og replay avslås; challengen er brent etter et formålsavslag.
 *   D  E1: en signatur fra en enhet re-nøkler ikke en eksisterende rad (hverken en annen enhets, enhetens egen eller den nøkkelløse seed-raden) i noen modus; eierens billett for nettopp raden virker; revisjonssporet sier hvilken enhet som gikk god, hvilken rad og gammelt/nytt fingeravtrykk.
 *   R  (fiksrunde 1) eierens billett re-nøkler en eksisterende rad gjennom ekte `main.ts`: ny nøkkel virker, gammel avvises, utestående grants revokeres; uten billett: 403 og eierens nøkkel gjelder fortsatt.
 * (Valideringen av `/devices/challenge` ligger i `secfix2-device-proof-route.test.ts`; tre-ganger-tre-matrisen på tjenestenivå i `modules/core/test/secfix2-device-proof-matrix.test.ts`.)
 * Alt er sammensatt ved kjøring; ingen verdier som ligner hemmeligheter.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_sf2_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const PG_PW = `pg-${randomBytes(9).toString("hex")}`;
const MODES = ["observe", "enforce"] as const;
type Mode = (typeof MODES)[number];
const VOICE_GATEWAY_HOST = "voice.sf2.example:3020";

let stopPg: (() => Promise<void>) | undefined;
let pgInstance: InstanceType<typeof EmbeddedPostgres>;
let pgPort = 0;
const children: ChildProcess[] = [];

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };

interface World {
  readonly mode: Mode;
  readonly tenant: string;
  readonly person: string;
  readonly baseUrl: string;
  readonly admin: pg.Pool;
  readonly child: ChildProcess;
  web: { id: string; keys: KeyPair };
  phone: { id: string; keys: KeyPair };
}

const pemOf = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();
const newKeys = (): KeyPair => generateKeyPairSync("ed25519");
/** Den GAMLE klientens signatur: rå challenge-bytes, ingen domeneskilt melding. */
const rawSign = (privateKey: KeyObject, challenge: string): string => sign(null, Buffer.from(challenge, "utf8"), privateKey).toString("base64");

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

function spawnApi(env: NodeJS.ProcessEnv, cwd: string): { child: ChildProcess; getLog: () => string } {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", "main.ts")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  const onData = (buf: Buffer): void => {
    log += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  return { child, getLog: () => log };
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  });
}

async function post(baseUrl: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/**
 * Én ekte api-prosess med egen database per (modus, gruppe). Autentiseringsrutene har en per-IP-grense (30 per minutt, `AUTH_ROUTES`) som ikke kan overstyres via miljøet i `main.ts`; hver gruppe holder seg derfor under ca. 25 kall,
 * og gruppene deler ikke prosess. Grensen er en del av det som testes (ekte oppstart), ikke noe som skrus av.
 */
async function bootWorld(mode: Mode, group: string): Promise<World> {
  const db = `jarvis_sf2_${mode}_${group}`;
  const tenant = `tenant-sf2-${mode}-${group}`;
  const person = `person-sf2-${mode}-${group}`;
  await pgInstance.createDatabase(db);
  const admin = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: db, user: "postgres", password: PG_PW });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${tenant}','Flow','person') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${person}','Flow') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${person}','${tenant}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf2','${tenant}','personal') ON CONFLICT DO NOTHING;
  `);
  // Seed-radene (jarvis-core, tale-gatewayen, dev-web) skrives av migreringssteget i drift (`migrate-main.ts`), ikke av `main.ts`: samme funksjon her, så testen har de ekte, nøkkelløse radene.
  await seedOwner(admin, { tenant_id: tenant, owner_person_id: person, owner_display_name: "Flow" });
  const web = { id: "web-sf2", keys: newKeys() };
  const phone = { id: "phone-sf2", keys: newKeys() };
  for (const [row, deviceKind] of [[web, "web_browser"], [phone, "iphone"]] as const) {
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, $5, 'trusted_provisioning')",
      [row.id, tenant, person, pemOf(row.keys.publicKey), deviceKind]
    );
  }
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
    JARVIS_OWNER_NAME: "Flow",
    JARVIS_STEPUP_CHANNEL_BINDING: mode,
    // F4-4 d: en eksakt, konfigurert gateway-vert i sidenes CSP (ved siden av sidens egen vert); bevises mot den ekte prosessen under (`F4-4 d`).
    JARVIS_VOICE_GATEWAY_HOSTS: VOICE_GATEWAY_HOST,
    JARVIS_API_PORT: port
  };
  const started = spawnApi(env, await mkdtemp(join(tmpdir(), "jarvis-sf2-")));
  let exited: number | null | undefined;
  started.child.on("exit", (code) => {
    exited = code;
  });
  const t0 = Date.now();
  while (!started.getLog().includes("jarvis-api listening") && exited === undefined && Date.now() - t0 < 150_000) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!started.getLog().includes("jarvis-api listening")) throw new Error(`api startet ikke (exit ${String(exited)}):\n${started.getLog().slice(-2500)}`);
  return { mode, tenant, person, baseUrl: `http://127.0.0.1:${port}`, admin, child: started.child, web, phone };
}

async function shutdown(w: World | undefined): Promise<void> {
  if (w === undefined) return;
  await killAndWait(w.child);
  await w.admin.end();
}

async function challengeFor(w: World, deviceId: string, purpose: DeviceProofPurpose): Promise<string> {
  const issued = await post(w.baseUrl, "/devices/challenge", { device_id: deviceId, purpose });
  expect(issued.status).toBe(200);
  const challenge = issued.body["challenge"];
  expect(typeof challenge).toBe("string");
  return challenge as string;
}

async function authorizeSession(w: World, deviceId: string, challenge: string, signature: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(w.baseUrl, "/session/authorize", { channel: "web", person_id: w.person, tenant_id: w.tenant, device_id: deviceId, memory_space: "personal", device_proof: { challenge, signature } });
}

async function authorizeVoice(w: World, deviceId: string, challenge: string, signature: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(w.baseUrl, "/voice/session/authorize", { person_id: w.person, tenant_id: w.tenant, device_id: deviceId, memory_space: "personal", device_proof: { challenge, signature } });
}

async function register(w: World, input: { target: string; pem: string; authorizing: string; challenge: string; signature: string }): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(w.baseUrl, "/devices/register", {
    tenant_id: w.tenant,
    person_id: w.person,
    device: { device_id: input.target, public_key_pem: input.pem },
    enrollment: { kind: "device_proof", authorizing_device_id: input.authorizing, challenge: input.challenge, signature: input.signature }
  });
}

async function registerWithTicket(w: World, target: string, pem: string, ticket: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(w.baseUrl, "/devices/register", { tenant_id: w.tenant, person_id: w.person, device: { device_id: target, public_key_pem: pem }, enrollment: { kind: "enrollment_ticket", ticket } });
}

/** Et ekte `enroll`-bevis: utfordring for formålet `enroll`, signatur over den domeneskilte meldingen med nøkkelavtrykket til nøkkelen som SKAL innrulleres. */
async function enrollViaProof(w: World, input: { authorizing: string; signer: KeyObject; target: string; pem: string; signedDigestOf?: string }): ReturnType<typeof post> {
  const challenge = await challengeFor(w, input.authorizing, "enroll");
  const signature = signDeviceProof(input.signer, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(input.signedDigestOf ?? input.pem) });
  return register(w, { target: input.target, pem: input.pem, authorizing: input.authorizing, challenge, signature });
}

async function storedKey(w: World, deviceId: string): Promise<string | null> {
  const res = await w.admin.query("SELECT public_key_pem FROM devices WHERE device_id = $1", [deviceId]);
  return res.rowCount === 0 ? null : (res.rows[0].public_key_pem as string | null);
}

async function auditRows(w: World, type: string, deviceId: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown> }>> {
  return (await w.admin.query("SELECT decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 AND device_id = $3 ORDER BY audit_id", [w.tenant, type, deviceId])).rows;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf2-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: PG_PW, port: p, persistent: false }), {
    identity: { user: "postgres", password: PG_PW, database: "postgres" }
  });
  stopPg = leased.stop;
  pgPort = leased.port;
  pgInstance = leased.postgres;
  // Rollen er klyngeomfattende: opprettes én gang her, og hver database gir den `jarvis_app` etter egen migrering.
  const bootstrap = new pg.Pool({ host: "127.0.0.1", port: pgPort, database: "postgres", user: "postgres", password: PG_PW });
  bootstrap.on("error", () => undefined);
  await bootstrap.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await bootstrap.end();
}, 300_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  await stopPg?.();
}, 120_000);

describe.each(MODES)("WP-SECFIX2 flyttest gjennom ekte main.ts (JARVIS_STEPUP_CHANNEL_BINDING=%s)", (mode) => {
  describe("positiv vei for de tre formålene og E1 (ca. 20 kall)", () => {
    let w: World;
    beforeAll(async () => {
      w = await bootWorld(mode, "pos");
    }, 400_000);
    afterAll(async () => shutdown(w), 120_000);

    it("B1: formål `session`: bevis over den domeneskilte meldingen gir et grant gjennom /session/authorize; samme bevis kan ikke brukes to ganger", async () => {
      const challenge = await challengeFor(w, w.web.id, "session");
      const signature = signDeviceProof(w.web.keys.privateKey, { purpose: "session", challenge });
      const ok = await authorizeSession(w, w.web.id, challenge, signature);
      expect(ok.status).toBe(200);
      expect(ok.body["ok"]).toBe(true);
      expect((ok.body["grant"] as { grant_token?: unknown }).grant_token).toEqual(expect.any(String));
      const replay = await authorizeSession(w, w.web.id, challenge, signature);
      expect(replay.status).toBe(403);
      expect(replay.body["reason"]).toBe("device_proof_invalid");
    });

    it("B2: formål `voice_session`: bevis gir et tale-grant gjennom /voice/session/authorize", async () => {
      const challenge = await challengeFor(w, w.web.id, "voice_session");
      const signature = signDeviceProof(w.web.keys.privateKey, { purpose: "voice_session", challenge });
      const ok = await authorizeVoice(w, w.web.id, challenge, signature);
      expect(ok.status).toBe(200);
      expect(ok.body["ok"]).toBe(true);
      expect((ok.body["grant"] as { grant_token?: unknown }).grant_token).toEqual(expect.any(String));
    });

    it("B3: formål `enroll`: en NY enhet innrulleres med riktig nøkkelbinding (rotated=false) og revisjonen sier hvilken enhet som gikk god", async () => {
      const fresh = newKeys();
      const target = "new-sf2";
      const ok = await enrollViaProof(w, { authorizing: w.web.id, signer: w.web.keys.privateKey, target, pem: pemOf(fresh.publicKey) });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ ok: true, registered: target, rotated: false });
      expect(await storedKey(w, target)).toBe(pemOf(fresh.publicKey));
      const audit = await auditRows(w, "device.enrolled", target);
      expect(audit).toHaveLength(1);
      expect(audit[0]?.payload).toMatchObject({ authorizing_device_id: w.web.id, previous_key_fingerprint: null });
      expect(audit[0]?.payload["new_key_fingerprint"]).toEqual(expect.any(String));
    });

    it("D1 (E1): en signatur fra nettleseren re-nøkler IKKE telefonens rad (403 enrollment_ticket_required, nøkkelen uendret); revisjonen bærer vitne, rad og fingeravtrykk", async () => {
      const before = await storedKey(w, w.phone.id);
      const attacker = newKeys();
      const denied = await enrollViaProof(w, { authorizing: w.web.id, signer: w.web.keys.privateKey, target: w.phone.id, pem: pemOf(attacker.publicKey) });
      expect(denied.status).toBe(403);
      expect(denied.body["reason"]).toBe("enrollment_ticket_required");
      expect(await storedKey(w, w.phone.id)).toBe(before);
      const audit = await auditRows(w, "device.enrollment_denied", w.phone.id);
      const last = audit[audit.length - 1];
      expect(last?.reason).toBe("enrollment_ticket_required");
      expect(last?.payload).toMatchObject({ authorizing_device_id: w.web.id });
      expect(last?.payload["previous_key_fingerprint"]).toEqual(expect.any(String));
      expect(last?.payload["attempted_key_fingerprint"]).toEqual(expect.any(String));
      expect(last?.payload["previous_key_fingerprint"]).not.toBe(last?.payload["attempted_key_fingerprint"]);
    });

    it("D2 (E1): den nøkkelløse seed-raden `dev-web` tas ikke i bruk med en signatur fra en annen enhet; eierens billett for raden virker", async () => {
      const seed = await w.admin.query("SELECT device_id, public_key_pem, device_kind FROM devices WHERE device_id IN ('dev-web', 'jarvis-voice-live') ORDER BY device_id");
      expect(seed.rows).toEqual([
        { device_id: "dev-web", public_key_pem: null, device_kind: "web_browser" },
        { device_id: "jarvis-voice-live", public_key_pem: null, device_kind: "voice_gateway" }
      ]);
      for (const seedRow of ["dev-web", "jarvis-voice-live"]) {
        const denied = await enrollViaProof(w, { authorizing: w.web.id, signer: w.web.keys.privateKey, target: seedRow, pem: pemOf(newKeys().publicKey) });
        expect(denied.status, seedRow).toBe(403);
        expect(denied.body["reason"], seedRow).toBe("enrollment_ticket_required");
        expect(await storedKey(w, seedRow), seedRow).toBeNull();
      }
      const ticket = await createEnrollmentTicket(w.admin, { tenant_id: w.tenant, person_id: w.person, device_id: "dev-web", device_kind: "web_browser" });
      const owner = newKeys();
      const ok = await registerWithTicket(w, "dev-web", pemOf(owner.publicKey), ticket.ticket);
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ ok: true, registered: "dev-web" });
      expect(await storedKey(w, "dev-web")).toBe(pemOf(owner.publicKey));
      const audit = await auditRows(w, "device.enrolled", "dev-web");
      expect(audit[audit.length - 1]?.payload).toMatchObject({ authorizing_device_id: null, previous_key_fingerprint: null });
    });

    it("D3: eierens billett for telefonens rad re-nøkler den (ticket-veien er uendret) med gammelt og nytt fingeravtrykk i revisjonen", async () => {
      const ticket = await createEnrollmentTicket(w.admin, { tenant_id: w.tenant, person_id: w.person, device_id: w.phone.id, device_kind: "iphone" });
      const replacement = newKeys();
      const ok = await registerWithTicket(w, w.phone.id, pemOf(replacement.publicKey), ticket.ticket);
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ ok: true, registered: w.phone.id, rotated: true });
      expect(await storedKey(w, w.phone.id)).toBe(pemOf(replacement.publicKey));
      const audit = await auditRows(w, "device.enrolled", w.phone.id);
      const last = audit[audit.length - 1]?.payload;
      expect(last).toMatchObject({ authorizing_device_id: null });
      expect(last?.["previous_key_fingerprint"]).toEqual(expect.any(String));
      expect(last?.["new_key_fingerprint"]).toEqual(expect.any(String));
    });

    it("F4-4 d: den ekte prosessen låser sidenes CSP `connect-src` til sidens egen vert på 3020 og den konfigurerte verten (ingen jokertegn), og sidene bærer de delte skriptene", async () => {
      for (const path of ["/voice", "/dashboard", "/chat", "/control"]) {
        const res = await fetch(`${w.baseUrl}${path}`);
        expect(res.status, path).toBe(200);
        const csp = res.headers.get("content-security-policy") ?? "";
        expect(csp, path).toContain(`connect-src 'self' ws://127.0.0.1:3020 wss://127.0.0.1:3020 ws://${VOICE_GATEWAY_HOST} wss://${VOICE_GATEWAY_HOST};`);
        expect(csp, path).not.toMatch(/\*/);
        const html = await res.text();
        expect(html, path).toContain("const JarvisDeviceProof = ");
        expect(html, path).toContain("const JarvisDeviceKey = ");
        expect(html, path).not.toContain("<!--JARVIS_DEVICE_KEY_SCRIPT-->");
      }
    });

    it("B4 (til slutt): nettleseren kan IKKE rotere sin EGEN nøkkel med et bevis alene (403 enrollment_ticket_required, i begge moduser); eierens nøkkel gjelder fortsatt, den fremmede nøkkelen gir ingen økt, og det brukte beviset kan ikke spilles av igjen", async () => {
      const ownerKeys = w.web.keys;
      const before = await storedKey(w, w.web.id);
      const attacker = newKeys();
      const challenge = await challengeFor(w, w.web.id, "enroll");
      const signature = signDeviceProof(ownerKeys.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(pemOf(attacker.publicKey)) });
      const denied = await register(w, { target: w.web.id, pem: pemOf(attacker.publicKey), authorizing: w.web.id, challenge, signature });
      expect(denied.status).toBe(403);
      expect(denied.body).toEqual({ ok: false, reason: "enrollment_ticket_required" });
      const replay = await register(w, { target: w.web.id, pem: pemOf(attacker.publicKey), authorizing: w.web.id, challenge, signature });
      expect(replay.status).toBe(403);
      expect(replay.body["reason"]).toBe("authorizing_device_proof_invalid");
      expect(await storedKey(w, w.web.id)).toBe(before);
      expect(await auditRows(w, "device.enrolled", w.web.id)).toHaveLength(0);
      // Avslaget på regelen bærer vitnet og raden; den avspilte signaturen gir en egen, nøytral avslagsrad uten nyttelast.
      const deniedAudit = (await auditRows(w, "device.enrollment_denied", w.web.id)).filter((row) => row.reason === "enrollment_ticket_required");
      expect(deniedAudit).toHaveLength(1);
      expect(deniedAudit[0]?.payload).toMatchObject({ rule: "device_proof_existing_row", authorizing_device_id: w.web.id, target_had_key: true });

      const viaOwner = await challengeFor(w, w.web.id, "session");
      const accepted = await authorizeSession(w, w.web.id, viaOwner, signDeviceProof(ownerKeys.privateKey, { purpose: "session", challenge: viaOwner }));
      expect(accepted.status).toBe(200);
      const viaAttacker = await challengeFor(w, w.web.id, "session");
      const refused = await authorizeSession(w, w.web.id, viaAttacker, signDeviceProof(attacker.privateKey, { purpose: "session", challenge: viaAttacker }));
      expect(refused.status).toBe(403);
    });
  });

  describe("eierens billett re-nøkler en eksisterende rad; uten billett gjelder eierens nøkkel (ca. 11 kall)", () => {
    let w: World;
    beforeAll(async () => {
      w = await bootWorld(mode, "rekey");
    }, 400_000);
    afterAll(async () => shutdown(w), 120_000);

    const openGrants = async (): Promise<number> =>
      Number(((await w.admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1 AND device_id = $2 AND revoked_at IS NULL", [w.tenant, w.web.id])).rows[0] as { n: number }).n);

    it("R1: uten billett avslås re-nøkling av en eksisterende rad (403, nøkkel og grants uendret, eierens nøkkel gjelder fortsatt); med eierens billett re-nøkles raden: ny nøkkel virker, gammel nøkkel avvises og utestående grants er revokert", async () => {
      const ownerKeys = w.web.keys;
      const ownerPem = pemOf(ownerKeys.publicKey);
      // et utestående grant fra eierens nøkkel, så revokeringen kan observeres
      const c0 = await challengeFor(w, w.web.id, "session");
      expect((await authorizeSession(w, w.web.id, c0, signDeviceProof(ownerKeys.privateKey, { purpose: "session", challenge: c0 }))).status).toBe(200);
      expect(await openGrants()).toBe(1);

      // uten billett: et bevis fra enheten selv (formål `enroll`, bundet til den fremmede nøkkelen) re-nøkler ikke raden
      const stranger = newKeys();
      const denied = await enrollViaProof(w, { authorizing: w.web.id, signer: ownerKeys.privateKey, target: w.web.id, pem: pemOf(stranger.publicKey) });
      expect(denied.status).toBe(403);
      expect(denied.body).toEqual({ ok: false, reason: "enrollment_ticket_required" });
      expect(await storedKey(w, w.web.id)).toBe(ownerPem);
      expect(await openGrants(), "avslaget rører ingen grants").toBe(1);
      const c1 = await challengeFor(w, w.web.id, "session");
      expect((await authorizeSession(w, w.web.id, c1, signDeviceProof(ownerKeys.privateKey, { purpose: "session", challenge: c1 }))).status, "eierens nøkkel gjelder fortsatt").toBe(200);
      expect(await openGrants()).toBe(2);

      // med eierens billett for raden (utstedt på verten): raden re-nøkles, og alle utestående grants for enheten revokeres
      const ticket = await createEnrollmentTicket(w.admin, { tenant_id: w.tenant, person_id: w.person, device_id: w.web.id, device_kind: "web_browser" });
      const next = newKeys();
      const ok = await registerWithTicket(w, w.web.id, pemOf(next.publicKey), ticket.ticket);
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true, registered: w.web.id, rotated: true, revoked_grants: 2 });
      expect(await storedKey(w, w.web.id)).toBe(pemOf(next.publicKey));
      expect(await openGrants(), "alle utestående grants er revokert").toBe(0);
      const audit = await auditRows(w, "device.enrolled", w.web.id);
      expect(audit).toHaveLength(1);
      expect(audit[0]?.payload).toMatchObject({ enrollment_method: "enrollment_ticket", authorizing_device_id: null, rotated: true, revoked_grants: 2 });

      // den nye nøkkelen gir en økt, den gamle (eierens forrige nøkkel) gjør det ikke
      const viaNew = await challengeFor(w, w.web.id, "session");
      expect((await authorizeSession(w, w.web.id, viaNew, signDeviceProof(next.privateKey, { purpose: "session", challenge: viaNew }))).status).toBe(200);
      const viaOld = await challengeFor(w, w.web.id, "session");
      const refused = await authorizeSession(w, w.web.id, viaOld, signDeviceProof(ownerKeys.privateKey, { purpose: "session", challenge: viaOld }));
      expect(refused.status).toBe(403);
      expect(refused.body["reason"]).toBe("device_proof_invalid");
    });
  });

  describe("kryss-formål gjennom de ekte rutene (ca. 14 kall)", () => {
    let w: World;
    beforeAll(async () => {
      w = await bootWorld(mode, "cross");
    }, 400_000);
    afterAll(async () => shutdown(w), 120_000);

    it("C1: en nonce utstedt for formål P avslås hos hver forbruker av et annet formål (alle seks skeve par), og er brent etterpå", async () => {
      const consumers: Record<DeviceProofPurpose, (challenge: string, signature: string, pem: string) => Promise<{ status: number; body: Record<string, unknown> }>> = {
        session: (challenge, signature) => authorizeSession(w, w.web.id, challenge, signature),
        voice_session: (challenge, signature) => authorizeVoice(w, w.web.id, challenge, signature),
        enroll: (challenge, signature, pem) => register(w, { target: "cross-sf2", pem, authorizing: w.web.id, challenge, signature })
      };
      const signFor = (purpose: DeviceProofPurpose, challenge: string, pem: string): string =>
        signDeviceProof(w.web.keys.privateKey, purpose === "enroll" ? { purpose, challenge, enrolled_key_sha256: deviceKeyDigestFromPem(pem) } : { purpose, challenge });
      let pairs = 0;
      for (const issuedFor of DEVICE_PROOF_PURPOSES) {
        for (const consumer of DEVICE_PROOF_PURPOSES) {
          if (issuedFor === consumer) continue;
          const pem = pemOf(newKeys().publicKey);
          const challenge = await challengeFor(w, w.web.id, issuedFor);
          // signert for forbrukerens formål over en challenge utstedt for et annet formål: avslås og brenner challengen
          const wrong = await consumers[consumer](challenge, signFor(consumer, challenge, pem), pem);
          expect(wrong.status, `${issuedFor}->${consumer}`).toBe(403);
          expect(wrong.body["ok"], `${issuedFor}->${consumer}`).toBe(false);
          pairs += 1;
        }
      }
      expect(pairs).toBe(6);
      // brent: det samme (formålsriktige) beviset hos riktig forbruker er nå ugyldig
      const challenge = await challengeFor(w, w.web.id, "session");
      expect((await consumers.voice_session(challenge, signFor("voice_session", challenge, ""), "")).status).toBe(403);
      expect((await consumers.session(challenge, signFor("session", challenge, ""), "")).status).toBe(403);
      expect(await storedKey(w, "cross-sf2")).toBeNull();
    });
  });

  describe("rå signatur og feil nøkkelbinding (ca. 10 kall)", () => {
    let w: World;
    beforeAll(async () => {
      w = await bootWorld(mode, "raw");
    }, 400_000);
    afterAll(async () => shutdown(w), 120_000);

    it("C2: den rå challenge-signaturen (gammel klient) avslås hos alle tre forbrukere", async () => {
      const sessionChallenge = await challengeFor(w, w.web.id, "session");
      const s = await authorizeSession(w, w.web.id, sessionChallenge, rawSign(w.web.keys.privateKey, sessionChallenge));
      expect(s.status).toBe(403);
      expect(s.body["reason"]).toBe("device_proof_invalid");
      const voiceChallenge = await challengeFor(w, w.web.id, "voice_session");
      const v = await authorizeVoice(w, w.web.id, voiceChallenge, rawSign(w.web.keys.privateKey, voiceChallenge));
      expect(v.status).toBe(403);
      const enrollChallenge = await challengeFor(w, w.web.id, "enroll");
      const e = await register(w, { target: "raw-sf2", pem: pemOf(newKeys().publicKey), authorizing: w.web.id, challenge: enrollChallenge, signature: rawSign(w.web.keys.privateKey, enrollChallenge) });
      expect(e.status).toBe(403);
      expect(e.body["reason"]).toBe("authorizing_device_proof_invalid");
      expect(await storedKey(w, "raw-sf2")).toBeNull();
    });

    it("C3: et `enroll`-bevis for nøkkel X kan ikke innrullere nøkkel Y, og en fremmed signatør kan ikke innrullere noe (authorizing_device_proof_invalid, ingenting skrevet)", async () => {
      const x = pemOf(newKeys().publicKey);
      const y = pemOf(newKeys().publicKey);
      const denied = await enrollViaProof(w, { authorizing: w.web.id, signer: w.web.keys.privateKey, target: "bind-sf2", pem: y, signedDigestOf: x });
      expect(denied.status).toBe(403);
      expect(denied.body["reason"]).toBe("authorizing_device_proof_invalid");
      expect(await storedKey(w, "bind-sf2")).toBeNull();
      const stranger = await enrollViaProof(w, { authorizing: w.web.id, signer: newKeys().privateKey, target: "bind-sf2", pem: y });
      expect(stranger.status).toBe(403);
      expect(stranger.body["reason"]).toBe("authorizing_device_proof_invalid");
      expect(await storedKey(w, "bind-sf2")).toBeNull();
    });
  });
});
