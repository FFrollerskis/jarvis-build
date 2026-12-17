import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { growthServices, ledgerRowCounts, seedExperiment } from "./support/wpev11-db.ts";

/**
 * WP-EV11 fiksrunde 1 (F-A11 a): EKTE oppstart av den EKTE `main.ts` (egen prosess, samme kommando som i docker-compose) med `JARVIS_EV_OUTCOME_LEDGER` AV, PÅ og ugyldig, mot ekte Postgres med alle migrasjoner. Uten denne testen ble en fjernet
 * kobling i `main.ts` (konstruksjonen, `extraSections`, den nattlige jobben eller klokkeslettet) bare fanget av kildetekstskanningene i `wpev11-env.test.ts`, og flyttesten (`wpev11-flow-db.test.ts`) bygger komposisjonen selv og overlever en fjernet linje.
 *   K1  flagget AV (usatt), med klokka i barneprosessen satt til kl. 05:10 Oslo (en jobb registrert mot flagget ville da vært forfalt og lagt igjen en rad): api starter, spørsmålet «hvordan utvikler du deg» gir IKKE seksjonen «Utfallslager», og det finnes ingen `ev11_`-linje, ingen jobbrad og ingen rad i lageret.
 *   K2b flagget PÅ, men klokka i barneprosessen er kl. 04:30 Oslo (før jobben er forfalt): beredskapslinjen logges, men jobben kjører ikke. Sammen med K2 festet dette klokkeslettet (kl. 05) fra begge sider: en jobb flyttet til kl. 06 går i K2 aldri, en flyttet til kl. 03 eller 04 går allerede i K2b.
 *   K2  flagget PÅ med klokken i BARNEPROSESSEN satt til kl. 05:10 Oslo (et `Date`-skall lastet med `--import`; DB-klokka og testprosessen er urørt): beredskapslinjen logges, den nattlige jobben kjører og fører det avgjorte vekst-eksperimentet inn.
 *   K3  flagget PÅ (ekte klokke): samme spørsmål gir seksjonen «Utfallslager» fra den ekte inngangen (`/chat`).
 *   K4  ugyldig verdi (`On`, `on `): oppstarten nektes (exit 1) med kun koden i loggen, aldri verdien.
 * IKKE dekket her (ærlig PARTIAL): flagget PÅ uten migrasjon 285 (nektet oppstart) er dekket av enhetstestene for oppstartsvakten, ikke av en egen prosess.
 * Alt er sammensatt ved kjøring; ingen verdier som ligner hemmeligheter.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RT_USER = "jarvis_ev11_boot_rt";
const RT_PW = `rt-${randomBytes(9).toString("hex")}`;
const TENANT = "tenant-ev11-boot";
const PERSON = "person-ev11-boot";
const DEVICE = "device-ev11-boot";
const FLAG = "JARVIS_EV_OUTCOME_LEDGER";
const JOB = "evolution-outcome-ledger-sweep";
const QUESTION = "hvordan utvikler du deg";
const SECTION = "Utfallslager";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let rt: pg.Pool;
let port = 0;
const children: ChildProcess[] = [];
const deviceKey = generateKeyPairSync("ed25519");

function envFor(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? tmpdir(),
    JARVIS_ENV: "dev",
    JARVIS_DB_HOST: "127.0.0.1",
    JARVIS_DB_PORT: String(port),
    JARVIS_DB_NAME: "jarvis_ev11_boot",
    JARVIS_DB_USER: RT_USER,
    JARVIS_DB_PASSWORD: RT_PW,
    JARVIS_DB_ADMIN_USER: "postgres",
    JARVIS_TENANT_ID: TENANT,
    JARVIS_OWNER_PERSON_ID: PERSON,
    JARVIS_OWNER_NAME: "Boot",
    ...extra
  };
}

/** En ledig port (bind til 0 og slipp): unngår kollisjon mellom api-prosessene i testen. */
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

interface Running {
  readonly child: ChildProcess;
  readonly getLog: () => string;
  readonly exited: () => number | null | undefined;
}

function spawnEntry(env: NodeJS.ProcessEnv, cwd: string, preload?: string): Running {
  const args = ["--experimental-transform-types", "--no-warnings", ...(preload === undefined ? [] : ["--import", preload]), join(API_DIR, "src", "main.ts")];
  const child = spawn(process.execPath, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code;
  });
  const onData = (buf: Buffer): void => {
    log += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  return { child, getLog: () => log, exited: () => exited };
}

async function waitFor(cond: () => boolean, timeoutMs: number, what: string, getLog: () => string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout: ${what}\n${getLog().slice(-2500)}`);
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  });
}

const linesWith = (log: string, needle: string): string[] => log.split("\n").filter((l) => l.includes(needle));

/** Starter api-prosessen og venter til den lytter; feiler med loggen hvis den dør først. */
async function startListening(extra: Record<string, string>, preload?: string): Promise<Running & { readonly baseUrl: string }> {
  const apiPort = await freePort();
  const p = spawnEntry(envFor({ JARVIS_API_PORT: apiPort, ...extra }), await mkdtemp(join(tmpdir(), "jarvis-ev11-boot-")), preload);
  await waitFor(() => p.getLog().includes("jarvis-api listening") || p.exited() !== undefined, 150_000, "api listening", p.getLog);
  if (p.exited() !== undefined) throw new Error(`api avsluttet (exit ${String(p.exited())}) før listening:\n${p.getLog().slice(-2500)}`);
  return { ...p, baseUrl: `http://127.0.0.1:${apiPort}` };
}

async function post(baseUrl: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: res.status, body: { raw: text.slice(0, 500) } };
  }
}

/** En ekte tilgangsbevilling: utfordring med formål signert med enhetens nøkkel via den delte signeringsfunksjonen (samme vei som alle klienter, WP-SECFIX2). */
async function mintGrant(baseUrl: string): Promise<string> {
  const issued = await post(baseUrl, "/devices/challenge", { device_id: DEVICE, purpose: "session" });
  const challenge = issued.body["challenge"];
  if (typeof challenge !== "string") throw new Error(`challenge_failed:${issued.status}:${JSON.stringify(issued.body)}`);
  const signature = signDeviceProof(deviceKey.privateKey, { purpose: "session", challenge });
  const authorized = await post(baseUrl, "/session/authorize", { channel: "web", person_id: PERSON, tenant_id: TENANT, device_id: DEVICE, memory_space: "personal", device_proof: { challenge, signature } });
  const grant = authorized.body["grant"] as { grant_token?: string } | undefined;
  if (typeof grant?.grant_token !== "string") throw new Error(`authorize_failed:${authorized.status}`);
  return grant.grant_token;
}

/** Svaret på spørsmålet fra den ekte inngangen (`/chat`, hurtigbanen) som tekst. */
async function ask(baseUrl: string): Promise<{ status: number; text: string }> {
  const grant = await mintGrant(baseUrl);
  const res = await post(baseUrl, "/chat", { grant_token: grant, message: QUESTION });
  return { status: res.status, text: JSON.stringify(res.body) };
}

const schedulerRows = async (): Promise<unknown[]> =>
  (await admin.query("SELECT job_name, run_date::text AS run_date, attempts, completed_at IS NOT NULL AS completed, last_error FROM scheduler_state WHERE job_name = $1", [JOB])).rows;

/** Minutter siden midnatt på veggklokka i Oslo for et gitt tidspunkt. */
function osloMinuteOfDay(ms: number): number {
  const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo", hour12: false, hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(ms));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return (get("hour") % 24) * 60 + get("minute");
}

/**
 * Millisekunder å flytte klokka FRAM for at veggklokka i Oslo skal vise `hour:minute` (0 til under to døgn). Regnes om til treffet (høyst tre runder), så overgangen til og fra sommertid ikke gir feil klokkeslett:
 * en test som skal vise «jobben er forfalt» eller «jobben er ikke forfalt» må ikke bli feil to døgn i året.
 */
function msUntilOslo(hour: number, minute: number): number {
  const now = Date.now();
  const target = hour * 60 + minute;
  let offset = 0;
  for (let round = 0; round < 3; round += 1) {
    const forward = (((target - osloMinuteOfDay(now + offset)) % 1440) + 1440) % 1440;
    if (forward === 0) break;
    offset += forward * 60_000;
  }
  return offset;
}

/** Skriver et `Date`-skall som flytter klokka i BARNEPROSESSEN til `hour:minute` Oslo (lastes med `--import`; DB-klokka og testprosessen er urørt). */
async function writeClockShim(hour: number, minute: number): Promise<string> {
  const shim = join(await mkdtemp(join(tmpdir(), "jarvis-ev11-shim-")), "fake-date.mjs");
  await writeFile(
    shim,
    [
      `const OFFSET = ${msUntilOslo(hour, minute)};`,
      "const RealDate = Date;",
      "class FakeDate extends RealDate {",
      "  constructor(...args) { if (args.length === 0) super(RealDate.now() + OFFSET); else super(...args); }",
      "  static now() { return RealDate.now() + OFFSET; }",
      "}",
      "globalThis.Date = FakeDate;",
      ""
    ].join("\n")
  );
  return shim;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev11-boot-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_ev11_boot");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_ev11_boot", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query(`CREATE ROLE ${RT_USER} LOGIN PASSWORD '${RT_PW}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${RT_USER}`);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Boot','business') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}','Boot') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}','${TENANT}','owner') ON CONFLICT DO NOTHING;
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-ev11-boot-p','${TENANT}','personal'), ('sp-ev11-boot-b','${TENANT}','business') ON CONFLICT DO NOTHING;
  `);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')", [
    DEVICE, TENANT, PERSON, deviceKey.publicKey.export({ type: "spki", format: "pem" }).toString()
  ]);
  rt = createPool({ host: "127.0.0.1", port, database: "jarvis_ev11_boot", user: RT_USER, password: RT_PW });
  rt.on("error", () => undefined);
  // ÉTT avgjort vekst-eksperiment (regelen avgjør; maskinkilde) som den nattlige jobben skal føre inn
  await seedExperiment(growthServices(rt, admin), TENANT, { tag: "evboot", control: { impressions: 1000, clicks: 100 }, treatments: [{ key: "variant_b", arm: { impressions: 1000, clicks: 160 } }], decide: { by: "rule" } });
}, 300_000);

afterAll(async () => {
  for (const c of children) await killAndWait(c);
  await rt?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("WP-EV11 kobling: den ekte main.ts startes som egen prosess", () => {
  // K1 og K2b trenger begge en ventetid forbi ETT tikk i planleggeren (den tikker hvert minutt, første tikk etter 60 s) for å vise at INGENTING skjer. De deler derfor ventetiden: to prosesser startes etter hverandre, så ventes det én gang.
  describe("ingenting skjer: flagget AV (K1) og flagget PÅ før klokkeslettet (K2b)", () => {
    let off: (Running & { readonly baseUrl: string }) | undefined;
    let early: (Running & { readonly baseUrl: string }) | undefined;
    let offAnswer: { status: number; text: string } | undefined;

    beforeAll(async () => {
      // K1: flagget usatt, klokka i barnet kl. 05:10 Oslo (en jobb registrert mot flagget ville da vært forfalt og lagt igjen en rad)
      off = await startListening({}, await writeClockShim(5, 10));
      // K2b: flagget PÅ, klokka i barnet kl. 04:30 Oslo (jobben er ikke forfalt før kl. 05)
      early = await startListening({ [FLAG]: "on" }, await writeClockShim(4, 30));
      offAnswer = await ask(off.baseUrl);
      await new Promise((r) => setTimeout(r, 75_000));
    }, 450_000);

    afterAll(async () => {
      for (const p of [off, early]) if (p !== undefined) await killAndWait(p.child);
    }, 60_000);

    it("K1 flagget AV (usatt), også når den nattlige jobben ville vært forfalt (klokka i barnet er 05:10 Oslo): api starter, spørsmålet gir ingen «Utfallslager»-seksjon, og det finnes ingen ev11-linje, ingen jobbrad og ingen rad i lageret", async () => {
      expect(offAnswer?.status).toBe(200);
      expect(offAnswer?.text.length).toBeGreaterThan(50);
      expect(offAnswer?.text).not.toContain(SECTION);
      expect(linesWith(off?.getLog() ?? "", "ev11_")).toEqual([]);
      expect(await schedulerRows()).toEqual([]);
      expect(await ledgerRowCounts(admin, TENANT)).toEqual({ experiments: 0, decisions: 0, actions: 0, observations: 0 });
    });

    it("K2b flagget PÅ, men klokka i barneprosessen er kl. 04:30 Oslo (før den nattlige jobben er forfalt kl. 05): beredskapslinjen logges, men jobben kjører ikke (ingen oppsummering, ingen jobbrad, ingen rad i lageret)", async () => {
      expect(linesWith(early?.getLog() ?? "", "ev11_outcomes_enabled")).toHaveLength(1);
      expect(linesWith(early?.getLog() ?? "", "ev11_outcomes_sweep_completed")).toEqual([]);
      expect(linesWith(early?.getLog() ?? "", "ev11_outcomes_projection_failed")).toEqual([]);
      expect(await schedulerRows()).toEqual([]);
      expect(await ledgerRowCounts(admin, TENANT)).toEqual({ experiments: 0, decisions: 0, actions: 0, observations: 0 });
    });
  });

  it("K2 flagget PÅ med klokka i barneprosessen satt til kl. 05:10 Oslo: beredskapslinjen logges, den nattlige jobben kjører og fører det avgjorte vekst-eksperimentet inn i lageret", async () => {
    const api = await startListening({ [FLAG]: "on", JARVIS_EV_OUTCOME_RETENTION_DAYS: "180" }, await writeClockShim(5, 10));
    try {
      expect(linesWith(api.getLog(), "ev11_outcomes_enabled")).toHaveLength(1);
      await waitFor(() => api.getLog().includes("ev11_outcomes_sweep_completed") || api.getLog().includes("ev11_outcomes_projection_failed"), 110_000, "den nattlige jobben", api.getLog);
      expect(linesWith(api.getLog(), "ev11_outcomes_projection_failed")).toEqual([]);
      expect(linesWith(api.getLog(), "ev11_outcomes_sweep_completed")).toHaveLength(1);
      const rows = (await schedulerRows()) as Array<{ job_name: string; completed: boolean }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ job_name: JOB, completed: true });
      expect(await ledgerRowCounts(admin, TENANT)).toEqual({ experiments: 1, decisions: 1, actions: 0, observations: 1 });
    } finally {
      await killAndWait(api.child);
    }
  }, 480_000);

  it("K3 flagget PÅ (ekte klokke): spørsmålet fra den ekte inngangen (/chat, hurtigbanen) har seksjonen «Utfallslager»", async () => {
    const api = await startListening({ [FLAG]: "on" });
    try {
      const answer = await ask(api.baseUrl);
      expect(answer.status).toBe(200);
      expect(answer.text).toContain(SECTION);
    } finally {
      await killAndWait(api.child);
    }
  }, 300_000);

  it.each([["On"], ["on "]])("K4 ugyldig verdi %j: oppstarten nektes (exit 1) med kun koden i loggen, aldri verdien", async (value) => {
    const apiPort = await freePort();
    const p = spawnEntry(envFor({ JARVIS_API_PORT: apiPort, [FLAG]: value }), await mkdtemp(join(tmpdir(), "jarvis-ev11-boot-")));
    try {
      await waitFor(() => p.exited() !== undefined || p.getLog().includes("jarvis-api listening"), 150_000, "avslutning", p.getLog);
      expect(p.exited()).toBe(1);
      const refusal = linesWith(p.getLog(), "ev11_outcomes_config_invalid_refusing_to_start");
      expect(refusal).toHaveLength(1);
      expect(refusal[0]).toContain("ev11_flag_invalid");
      expect(p.getLog()).not.toContain(`"${value}"`);
      expect(p.getLog()).not.toContain("jarvis-api listening");
    } finally {
      await killAndWait(p.child);
    }
  }, 300_000);
});
