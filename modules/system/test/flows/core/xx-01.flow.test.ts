import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  API_SRC_DIR, INFRA_KEYS, NEVER_IN_RUNTIME, REQUIRED_PRELOAD_HOOKS, SERVICE_ENV, System, TEST_ONLY_ENV, allowedKeys, defineFlow, describeRow, extractRouteLiterals, isLoopbackRow,
  listenersOf, liveGroupMembers, probeRoute, procAvailable, readApiSources, routeKey, sweepLiterals, tcpSocketsOf, until,
  type ApiHandle, type ManagedProcess, type ServiceName
} from "../../../src/index.ts";

/**
 * XX-01 baseline-paritet: den ekte `apps/api/src/main.ts` og `worker-main.ts` som OS-prosesser mot embedded Postgres (ekte migrering) med
 * baseline-profilen (alle flagg AV). Beviser at hele komposisjonen starter, at rutetabellen er lik main-fixturen, at flagg-AV-atferden i
 * oppstartsloggene er lik main, og at ingenting forlater FakeWorld. Ingen tenant-data: kryss-tenant dekkes av CH-01/CH-02 og XX-03.
 */
const flow = defineFlow("XX-01");

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "baseline-routes.json");

/** Rutene hver baseline MÅ montere (helse, identitet/sesjon, chat, oppgaver, kill switch): bevis at en fixture-oppdatering ikke kan fjerne kjernen. */
const CORE_MOUNTED: readonly string[] = [
  "GET /live", "GET /health", "GET /ready", "GET /", "GET /chat", "POST /chat", "POST /session/authorize", "POST /devices/register", "POST /devices/challenge",
  "POST /voice/session/authorize", "POST /executive/query", "POST /tasks/submit", "POST /confirmations", "POST /infra/pause", "POST /infra/resume", "POST /infra/status"
];

interface FixtureRoute {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly status: number;
  readonly error?: string;
  readonly gate?: string;
}

function readFixture(): readonly FixtureRoute[] {
  const parsed = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as { routes: FixtureRoute[] };
  return parsed.routes;
}

function logEvents(text: string): Array<Record<string, unknown>> {
  return text.split("\n").flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return [];
    try {
      const value: unknown = JSON.parse(trimmed);
      return typeof value === "object" && value !== null ? [value as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

function eventOf(events: Array<Record<string, unknown>>, msg: string): Record<string, unknown> {
  const found = events.find((e) => e["msg"] === msg);
  if (found === undefined) throw new Error(`oppstartsloggen mangler «${msg}»`);
  return found;
}

/** Prosessens FAKTISKE miljønøkler (Linux: /proc), ellers det harnessen ga den. Aldri verdier. */
function liveEnvKeys(proc: ManagedProcess): string[] {
  const pid = proc.allPids.at(-1);
  const file = `/proc/${String(pid)}/environ`;
  if (pid === undefined || !existsSync(file)) return Object.keys(proc.spec.env);
  return readFileSync(file, "utf8").split("\0").filter((kv) => kv !== "").map((kv) => kv.slice(0, kv.indexOf("=")));
}

/** Prosessens FAKTISKE verdi for én miljønøkkel (Linux: /proc), ellers det harnessen ga den. */
function liveEnvValue(proc: ManagedProcess, key: string): string | undefined {
  const pid = proc.allPids.at(-1);
  const file = `/proc/${String(pid)}/environ`;
  if (pid === undefined || !existsSync(file)) return proc.spec.env[key];
  const entry = readFileSync(file, "utf8").split("\0").find((kv) => kv.startsWith(`${key}=`));
  return entry === undefined ? undefined : entry.slice(key.length + 1);
}

function liveCommandLine(proc: ManagedProcess): string[] | undefined {
  const pid = proc.allPids.at(-1);
  const file = `/proc/${String(pid)}/cmdline`;
  if (pid === undefined || !existsSync(file)) return undefined;
  return readFileSync(file, "utf8").split("\0").filter((part) => part !== "");
}

interface EgressLine {
  readonly seq?: number;
  readonly ts?: number;
  readonly proc?: string;
  readonly type?: string;
  readonly via?: string;
  readonly probe?: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly to?: string;
  readonly hooks?: number;
  readonly ipc?: boolean;
}

/** Preloadens egen, synkront skrevne egress-loggfil for prosessen (sannhetskilden; ikke det som kom over IPC). */
function egressLines(proc: ManagedProcess): EgressLine[] {
  if (!existsSync(proc.egressFile)) return [];
  return readFileSync(proc.egressFile, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as EgressLine);
}

/** Leder-pid (= prosessgruppe-id) for siste generasjon. */
function leaderPid(proc: ManagedProcess): number {
  const pid = proc.allPids.at(-1);
  if (pid === undefined) throw new Error(`ingen pid for ${proc.spec.name}`);
  return pid;
}

/**
 * Siste gang en av prosessens egne databaseforbindelser gikk tilbake til ledig tilstand (epoch-ms), målt i Postgres: sokkel-inoder fra /proc -> lokal port ->
 * `pg_stat_activity.client_port`. Worker-ens drain-løkke (hvert 2. sekund) spør databasen hver runde, så hver runde setter en NY verdi: to nye verdier er to nye runder.
 */
async function lastIdleAt(system: System, proc: ManagedProcess): Promise<number | undefined> {
  const ports = tcpSocketsOf(leaderPid(proc)).map((row) => row.port);
  if (ports.length === 0) return undefined;
  const res = await system.db.adminPool.query(
    "SELECT max(extract(epoch FROM state_change) * 1000)::float8 AS idle_ms FROM pg_stat_activity WHERE datname = $1 AND state = 'idle' AND client_port = ANY($2::int[])",
    [system.db.database, ports]
  );
  return (res.rows[0] as { idle_ms: number | null }).idle_ms ?? undefined;
}

/** Selvtestens nøkler (hver vektor har en probe som kjører INNE i prosessen) og hvilken `via` hver av dem skriver i loggen. */
const SELFTEST_KEYS = [
  "binding", "dgram", "dgram_bind", "dns", "dns_callback", "dns_resolve", "fetch", "inspector", "listen", "net", "spawn", "unix", "worker",
  ...(typeof process.execve === "function" ? ["execve"] : [])
].sort();

describe(`${flow.id} baseline-paritet (ekte api + worker)`, () => {
  let system: System;
  let api: ApiHandle;
  let worker: ManagedProcess;

  beforeAll(async () => {
    system = await System.create({ label: "xx01" });
    api = await system.startApi();
    worker = await system.startWorker();
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("api og worker er de ekte inngangene, startet med preload og kun env fra SERVICE_ENV", () => {
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    const checks: Array<[ManagedProcess, ServiceName, string]> = [
      [api.proc, "api", join(API_SRC_DIR, "main.ts")],
      [worker, "worker", join(API_SRC_DIR, "worker-main.ts")]
    ];
    for (const [proc, service, entry] of checks) {
      const commandLine = liveCommandLine(proc);
      if (commandLine !== undefined) {
        expect(commandLine).toContain(entry);
        expect(commandLine).toContain("--experimental-transform-types");
        const importFlag = commandLine.indexOf("--import");
        expect(importFlag).toBeGreaterThanOrEqual(0);
        expect(commandLine[importFlag + 1]).toMatch(/sys-preload\.mjs\?/);
      }
      const keys = liveEnvKeys(proc).filter((key) => !key.startsWith("NODE_CHANNEL_"));
      expect(keys.filter((key) => NEVER_IN_RUNTIME.includes(key))).toEqual([]);
      expect(keys.filter((key) => TEST_ONLY_ENV.includes(key))).toEqual([]);
      const allowed = allowedKeys(service);
      expect(keys.filter((key) => !allowed.has(key))).toEqual([]);
      expect(keys.every((key) => SERVICE_ENV[service].includes(key) || INFRA_KEYS.includes(key))).toBe(true);
      // PATH er en TOM mappe eid av harnessen (ingen binær fra verten, ingen curl/docker/git/shell å starte; ingen flyt trenger en), og HOME er harnessens
      // egen: aldri forelderens. Verdiene leses fra den levende prosessen, ikke fra det harnessen mente å gi den.
      const harnessBin = join(system.tmp, "bin");
      expect(liveEnvValue(proc, "PATH"), `${service}: PATH`).toBe(harnessBin);
      expect(readdirSync(harnessBin), `${service}: ${harnessBin} skal være tom`).toEqual([]);
      expect(liveEnvValue(proc, "HOME"), `${service}: HOME`).toBe(join(system.tmp, "home"));
    }
    expect(system.profile.name).toBe("baseline");
  });

  flow.step("preloaden er aktiv med alle hooks, og api og worker lytter kun på loopback", () => {
    if (!procAvailable()) throw new Error("proc_unavailable: flyten krever Linux /proc");
    for (const proc of [api.proc, worker]) {
      const events = egressLines(proc);
      const active = events.find((e) => e.type === "preload_active");
      expect(active, `${proc.spec.name}: preload_active mangler i egress-loggen`).toBeDefined();
      expect(active?.ipc, `${proc.spec.name}: IPC-kanal`).toBe(true);
      expect(active?.hooks).toBe(REQUIRED_PRELOAD_HOOKS.length);
      // Hvert lyttende TCP-socket prosessen eier (lest fra kjernen, ikke fra preloaden) er loopback: aldri 0.0.0.0 eller ::.
      const listeners = listenersOf(leaderPid(proc));
      expect(listeners.filter((row) => !isLoopbackRow(row)).map(describeRow), `${proc.spec.name} lytter utenfor loopback`).toEqual([]);
    }
    // api-en kaller `server.listen(port, cb)` uten vert (main.ts): uten omskrivingen ville kjernen bundet 0.0.0.0/::. Beviset er begge deler:
    // preloaden logget omskrivingen, og kjernen viser et loopback-lyttende socket på nøyaktig api-porten.
    const apiListeners = listenersOf(leaderPid(api.proc));
    expect(apiListeners.map((row) => row.port), "api-porten finnes blant lytterne").toContain(api.port);
    expect(apiListeners.filter((row) => row.port === api.port).every(isLoopbackRow)).toBe(true);
    expect(egressLines(api.proc).filter((e) => e.type === "listen_rewritten").map((e) => ({ to: e.to, port: e.port }))).toContainEqual({ to: "127.0.0.1", port: api.port });
  });

  flow.step("api og worker kobler til databasen som runtime-rollen: ikke superuser, ikke BYPASSRLS, aldri admin", async () => {
    const admin = system.db.adminPool;
    const runtime = system.db.runtimeUser;
    const role = await admin.query("SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = $1", [runtime]);
    expect(role.rows).toEqual([{ rolname: runtime, rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false }]);
    for (const proc of [api.proc, worker]) {
      // Prosessens egne DB-forbindelser: sokkel-inoder fra /proc/<pid>/fd -> lokal port -> pg_stat_activity.client_port. Uten minst én forbindelse
      // er beviset tomt, så vi poller (med tak) til prosessen har en.
      const users = await until(`pg_connections:${proc.spec.name}`, async () => {
        const ports = new Set(tcpSocketsOf(leaderPid(proc)).map((row) => row.port));
        const activity = await admin.query("SELECT usename, client_port FROM pg_stat_activity WHERE datname = $1 AND client_port IS NOT NULL AND pid <> pg_backend_pid()", [system.db.database]);
        const mine = (activity.rows as Array<{ usename: string; client_port: number }>).filter((row) => ports.has(row.client_port));
        return mine.length > 0 ? [...new Set(mine.map((row) => row.usename))] : undefined;
      }, 15_000, 250);
      expect(users, `${proc.spec.name} kobler til som`).toEqual([runtime]);
    }
  });

  flow.step("/live, /health og /ready svarer 200 og databasen er ok", async () => {
    const live = await probeRoute(api.baseUrl, { method: "GET", path: "/live" });
    expect(live.status).toBe(200);
    for (const path of ["/health", "/ready"]) {
      const res = await fetch(`${api.baseUrl}${path}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status?: string; service?: string; checks?: Record<string, string> };
      expect(body.status).toBe("ok");
      expect(body.service).toBe("jarvis-api");
      expect(body.checks).toEqual({ database: "ok" });
    }
  });

  flow.step("oppstartsloggene viser flagg-AV-atferd lik main og null feillinjer", async () => {
    expect(await system.startupFailures()).toEqual([]);
    const apiEvents = logEvents(api.proc.output());
    expect(eventOf(apiEvents, "jarvis-api listening")).toMatchObject({ port: api.port, db: true });
    expect(eventOf(apiEvents, "restricted_context_guard")).toMatchObject({ enabled: false });
    expect(eventOf(apiEvents, "council_proposals")).toMatchObject({ enabled: false });
    expect(eventOf(apiEvents, "chat_candidates")).toMatchObject({ chain: ["gemma_local", "gemma_hosted"], source: "default", unknown_members: [] });
    expect(eventOf(apiEvents, "executive_queue_owner")).toMatchObject({ owner: "worker" });
    expect(eventOf(apiEvents, "incident_producers_disabled")).toBeDefined();
    expect(eventOf(apiEvents, "ev0_change_ledger_boot")).toMatchObject({ status: "ok", count: 0 });
    expect(["verified", "not_verified"]).toContain(eventOf(apiEvents, "ev0_constitution_boot")["status"]);
    const workerEvents = logEvents(worker.output());
    expect(eventOf(workerEvents, "jarvis-worker started")).toMatchObject({ sandbox: "fail-closed" });
    expect(eventOf(workerEvents, "knowledge_sources")).toMatchObject({ configured: 0, entity_llm: "off" });
    // Baseline: ingen leverandørkall under oppstart (ingenting når FakeWorld), og ingen revisjonsrader uten bruker.
    expect(system.world.requests()).toEqual([]);
    expect(await system.rows.count("audit_events", system.db.owner.tenantId)).toBe(0);
  });

  flow.step("rutetabellen er lik main-fixturen: HVER rute i server.ts sonderes uten identitet", async () => {
    const fixture = readFixture();
    const code = extractRouteLiterals(readFileSync(join(API_SRC_DIR, "server.ts"), "utf8"));
    // Fixturen og koden har nøyaktig samme ruter (en ny rute uten fixture-rad, eller en fjernet rute, feiler her).
    const fixtureKeys = new Set(fixture.map(routeKey));
    const codeKeys = new Set(code.map(routeKey));
    expect([...codeKeys].filter((key) => !fixtureKeys.has(key)).sort()).toEqual([]);
    expect([...fixtureKeys].filter((key) => !codeKeys.has(key)).sort()).toEqual([]);
    expect(code.length).toBe(fixture.length);

    const observed = new Map<string, { status: number; error: string | undefined }>();
    for (const route of code) {
      const result = await probeRoute(api.baseUrl, route);
      observed.set(routeKey(route), { status: result.status, error: result.error });
    }
    const mismatches: string[] = [];
    for (const row of fixture) {
      const got = observed.get(routeKey(row));
      if (got?.status !== row.status || (got.error ?? null) !== (row.error ?? null)) {
        mismatches.push(`${routeKey(row)}: forventet ${row.status}/${row.error ?? "-"}, fikk ${got?.status}/${got?.error ?? "-"}`);
      }
    }
    expect(mismatches).toEqual([]);

    // Semantikk bak tabellen: montert = avviser uten identitet (aldri 500/502/429); 404 = bak et flagg som baseline IKKE setter (eller dev_only).
    const baselineKeys = new Set([...Object.keys(system.profile.sections.all), ...Object.keys(system.profile.sections.api)]);
    const apiNames = new Set(SERVICE_ENV.api);
    for (const row of fixture) {
      const got = observed.get(routeKey(row));
      if (row.status === 404) {
        expect(row.gate, `${routeKey(row)} er umontert og må oppgi gate`).toBeDefined();
        if (row.gate !== "dev_only") {
          expect(apiNames.has(row.gate as string), `${row.gate} står ikke i SERVICE_ENV.api`).toBe(true);
          expect(baselineKeys.has(row.gate as string), `${row.gate} er satt i baseline men ruten er umontert`).toBe(false);
        }
      } else {
        expect(row.gate, `${routeKey(row)} er montert og skal ikke ha gate`).toBeUndefined();
        expect([200, 400, 401, 403, 503]).toContain(got?.status);
        if (got?.status === 503) expect(got.error).toBe("not_configured");
        if (row.method === "POST") expect([400, 401, 403, 503]).toContain(got?.status);
      }
    }
    // Kjernen skal alltid være montert i baseline: en «oppdatert» fixture kan ikke stille fjerne den.
    for (const key of CORE_MOUNTED) {
      expect(observed.get(key)?.status, `${key} må være montert i baseline`).not.toBe(404);
      expect(fixture.find((row) => routeKey(row) === key)?.status, `${key} i fixturen`).not.toBe(404);
    }
  });

  flow.negative("literal-sweep: HVER sti-literal i api-kildene som ikke står i fixturen er umontert (404 not_found), uansett hvordan ruten er skrevet", async () => {
    // Trekkeren leser bare stilene den kjenner (`url.pathname === "..."`); sweepen leser ALLE sti-literaler i ALLE api-kilder og sonderer dem uten
    // identitet. En rute skrevet i en annen stil (switch, alias, endsWith, tabell, req.url, Map.set, ny modul) står ikke i fixturen og må da være 404.
    const fixture = readFixture();
    const known = new Set(fixture.map(routeKey));
    const literals = sweepLiterals(readApiSources());
    // Positiv kontroll: sweepen ser hver rute tabellen ser (rotstien «/» har ingen bokstav og tas av tabellsteget), ellers ville den vært blind for en ny.
    const seen = new Set(literals);
    expect(fixture.map((row) => row.path).filter((path) => path !== "/" && !seen.has(path))).toEqual([]);
    let probed = 0;
    const mounted: string[] = [];
    for (const path of literals) {
      for (const method of ["GET", "POST"] as const) {
        if (known.has(routeKey({ method, path }))) continue;
        const result = await probeRoute(api.baseUrl, { method, path });
        probed += 1;
        if (result.status !== 404 || result.error !== "not_found") mounted.push(`${method} ${path} -> ${result.status}/${result.error ?? "-"}`);
      }
    }
    expect(literals.length, "sweepen må ha mange kandidater (ellers er kontrollen tom)").toBeGreaterThan(150);
    expect(probed, "sweepen må faktisk sondere").toBeGreaterThan(200);
    expect(mounted, "ruter som svarer uten å stå i fixturen: en ny rute skrevet i en stil trekkeren ikke leser?").toEqual([]);
  });

  flow.negative("identitet i kroppen avvises før grant, og en ukjent rute gir 404 (aldri 500)", async () => {
    for (const field of ["tenant_id", "person_id", "device_id", "session_id"]) {
      const res = await fetch(`${api.baseUrl}/executive/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [field]: "tenant-attacker", grant_token: "ikke-en-grant" })
      });
      expect(res.status, field).toBe(400);
      expect(((await res.json()) as { error?: string }).error).toBe("identity_field_forbidden");
    }
    // Ingen montert grant-rute tar imot identitet fra kroppen: HVER rute som krever grant avviser identitetsfeltet FØR grant sjekkes.
    const grantRoutes = readFixture().filter((row) => row.method === "POST" && row.status === 401 && row.error === "grant_required");
    expect(grantRoutes.length, "rutetabellen må ha et realistisk antall grant-ruter (ellers er kontrollen tom)").toBeGreaterThanOrEqual(30);
    const accepted: string[] = [];
    for (const route of grantRoutes) {
      const res = await fetch(`${api.baseUrl}${route.path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenant_id: "tenant-attacker", grant_token: "ikke-en-grant" })
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status !== 400 || body.error !== "identity_field_forbidden") accepted.push(`${route.path}: ${res.status}/${body.error ?? "-"}`);
    }
    expect(accepted, "ruter som ikke avviser tenant_id i kroppen").toEqual([]);
    for (const method of ["GET", "POST"] as const) {
      const unknown = await probeRoute(api.baseUrl, { method, path: "/__sys_unknown_route__" });
      expect(unknown.status).toBe(404);
      expect(unknown.error).toBe("not_found");
    }
    const put = await fetch(`${api.baseUrl}/chat`, { method: "PUT", body: "{}" });
    expect(put.status).toBe(404);
    const noGrant = await fetch(`${api.baseUrl}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "status" }) });
    expect(noGrant.status).toBe(401);
  });

  flow.negative("utgående trafikk utenfor FakeWorld blokkeres og logges i de ekte prosessene", async () => {
    for (const proc of [api.proc, worker]) {
      const result = await proc.selfTest();
      expect(result.ok, `${proc.spec.name}: ${JSON.stringify(result.result)}`).toBe(true);
      // Ikke tomt: selvtesten dekker nøyaktig disse vektorene, og HVER er sann (en probe som mangler eller feiler stille får ikke passere).
      expect(Object.keys(result.result).sort()).toEqual(SELFTEST_KEYS);
      expect(Object.entries(result.result).filter(([, value]) => value !== true).map(([key]) => key)).toEqual([]);
    }
    // Selvtestens egne forsøk er merket som probe og regnes ikke som uventet; alt annet gjør det.
    system.procs.collectEgress();
    expect(system.world.unexpectedEgress()).toEqual([]);
    // Blokkert OG logget, i BEGGE prosessene: hver hook har minst én probe-hendelse i prosessens egen synkrone egress-logg (seq/ts/proc satt),
    // og ingen hendelse uten probe-merke finnes (det ville vært ekte, uventet trafikk).
    for (const proc of [api.proc, worker]) {
      const events = egressLines(proc);
      const probes = events.filter((e) => e.type === "egress_blocked" && e.probe === true);
      for (const via of REQUIRED_PRELOAD_HOOKS) {
        const forVia = probes.filter((e) => e.via === via);
        expect(forVia.length, `${proc.spec.name}: ingen ${via}-probe i egress-loggen`).toBeGreaterThan(0);
        for (const event of forVia) {
          expect(typeof event.seq).toBe("number");
          expect(typeof event.ts).toBe("number");
          expect(event.proc).toBe(`${proc.spec.name}@1`);
        }
      }
      expect(probes.filter((e) => e.via === "dns").length, `${proc.spec.name}: dns-probene (promises, callback, resolve)`).toBeGreaterThanOrEqual(3);
      expect(events.filter((e) => e.type === "egress_blocked" && e.probe !== true), `${proc.spec.name}: ekte (ikke-probe) blokkeringer`).toEqual([]);
    }
  });

  flow.step("prosessene lever videre, ingen uventet utgående trafikk og ingen hemmeligheter i logg", async () => {
    // Positivt livstegn i stedet for en fast ventetid: worker-ens drain-løkke rører databasen hver runde (2 s). Vent til to NYE runder er sett FØR sluttsjekkene
    // leses; da har en sen feil (drain_error, uventet utgående kall) hatt to runder på seg til å vise seg. Står løkken stille, feiler steget på tidsfristen.
    const startedAt = (await lastIdleAt(system, worker)) ?? 0;
    const rounds = new Set<number>();
    await until("worker_drain_rounds", async () => {
      const at = await lastIdleAt(system, worker);
      if (at !== undefined && at > startedAt) rounds.add(at);
      return rounds.size >= 2 ? true : undefined;
    }, 20_000, 250);
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    // Prosessgrupper målt i kjernen (/proc/*/stat) rett før stopp: kun lederen lever i hver gruppe, ingen barn og ingen barnebarn (prosessstart er
    // nektet, og en binær fra verten finnes ikke på PATH). Ikke tomt: lederen selv må sees, ellers har skanningen ikke funnet noe.
    for (const proc of [api.proc, worker]) {
      const pid = leaderPid(proc);
      const members = liveGroupMembers(pid);
      expect(members.map((m) => m.pid), `${proc.spec.name}: prosessgruppen ${pid}`).toEqual([pid]);
    }
    // WP-SECFIX6 (R6): rutesweepen sonderer de fire finans-webhookene uten identitet. Hvert avslag logges på stderr med en fast årsakskode (leverandør og `not_configured`/`credential_rejected`, aldri kropp,
    // header eller hemmelighet). Linjene vises FØR tillatelsen (en tillatelse skal aldri skjule en tom detektor), og tillatelsen gjelder kun denne meldingen.
    const financeRefusals = (await system.startupFailures()).filter((line) => line.includes("finance_webhook_refused"));
    expect(financeRefusals.length).toBeGreaterThanOrEqual(4);
    // En tillatelse kan bare si «meldingen og disse feltene er like» (`match`), aldri «og ingen andre felt». Derfor pinnes selve linjene fra den ekte api-prosessen her: nøyaktig nøkkelsettet
    // {msg, provider, reason, request_id} (et ekstra felt ville vært et nytt sted for innhold å lekke gjennom loggen), en kjent årsakskode og en forespørsels-id, og alle fire leverandørene sett.
    const refusals = financeRefusals.map((line) => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>);
    for (const record of refusals) {
      expect(Object.keys(record).sort(), JSON.stringify(record)).toEqual(["msg", "provider", "reason", "request_id"]);
      expect(["credential_rejected", "not_configured"], JSON.stringify(record)).toContain(record["reason"]);
      expect(String(record["request_id"]), JSON.stringify(record)).toMatch(/^req_[0-9a-f-]{36}$/);
    }
    const providers = ["neonomics", "stripe", "vipps", "wallester"];
    expect([...new Set(refusals.map((record) => record["provider"]))].sort()).toEqual(providers);
    for (const provider of providers) {
      system.allowStderr({
        msg: "finance_webhook_refused",
        match: { provider },
        reason: "rutesweepen (XX-01) sonderer de fire finans-webhookene uten identitet, og hvert avslag logges med en fast årsakskode uten kropp eller hemmelighet"
      });
    }
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`XX-01 timings ${JSON.stringify(system.timings)}`);
  });
});
