import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  API_SRC_DIR, INFRA_KEYS, NEVER_IN_RUNTIME, SERVICE_ENV, System, TEST_ONLY_ENV, allowedKeys, defineFlow, extractRouteLiterals, probeRoute, routeKey, sleep,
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

function liveCommandLine(proc: ManagedProcess): string[] | undefined {
  const pid = proc.allPids.at(-1);
  const file = `/proc/${String(pid)}/cmdline`;
  if (pid === undefined || !existsSync(file)) return undefined;
  return readFileSync(file, "utf8").split("\0").filter((part) => part !== "");
}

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

  it(flow.step("api og worker er de ekte inngangene, startet med preload og kun env fra SERVICE_ENV"), () => {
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
    }
    expect(system.profile.name).toBe("baseline");
  });

  it(flow.step("/live, /health og /ready svarer 200 og databasen er ok"), async () => {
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

  it(flow.step("oppstartsloggene viser flagg-AV-atferd lik main og null *_failed"), async () => {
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

  it(flow.step("rutetabellen er lik main-fixturen: HVER rute i server.ts sonderes uten identitet"), async () => {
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

  it(flow.negative("identitet i kroppen avvises før grant, og en ukjent rute gir 404 (aldri 500)"), async () => {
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

  it(flow.negative("utgående trafikk utenfor FakeWorld blokkeres og logges i de ekte prosessene"), async () => {
    for (const proc of [api.proc, worker]) {
      const result = await proc.selfTest();
      expect(result.ok, `${proc.spec.name}: ${JSON.stringify(result.result)}`).toBe(true);
      expect(result.result["net"]).toBe(true);
      expect(result.result["fetch"]).toBe(true);
      expect(result.result["dns"]).toBe(true);
    }
    // Selvtestens egne forsøk er merket som probe og regnes ikke som uventet; alt annet gjør det.
    system.procs.collectEgress();
    expect(system.world.unexpectedEgress()).toEqual([]);
  });

  it(flow.step("prosessene lever videre, ingen uventet utgående trafikk og ingen hemmeligheter i logg"), async () => {
    await sleep(2_000);
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`XX-01 timings ${JSON.stringify(system.timings)}`);
  });
});
