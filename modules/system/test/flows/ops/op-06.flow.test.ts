import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, settleDailySchedulers, sleep, until, type ApiHandle, type StderrAllow, type TenantSeed } from "../../../src/index.ts";

/**
 * OP-06: helse, beredskap og varsling ved degradering. Ekte api-prosess og ekte worker-prosess (vakthunden) mot ekte Postgres; kun Telegram er falsk (FakeWorld). Raden står `planned` med delbevis: tittelen lover at
 * «DB nede gir helse-modus», og det gjør det ikke (se under).
 *
 * Bevist: friskt system svarer 200 på /live, /health og /ready (databasen sjekkes) og vakthunden varsler ingenting; når databasen faller bort under drift (runtime-rollen mister LOGIN) blir /health og /ready 503, verken
 * passord, vert eller port står i noen av de to svarene, /live forblir 200, /chat nektes, og eieren får ett kritisk Telegram-varsel om databasen (ikke ett per tikk) fra vakthunden, som fortsatt virker fordi varselveien leser
 * tilbakekallinger fail-open; etterpå er alt tilbake. En api UTEN databasekonfig starter i helse-modus: /health 200 (prosessen er sin egen eneste avhengighet), men hver API-rute svarer 503 `not_configured`. En api MED
 * databasekonfig og død base ved oppstart går ikke i helse-modus: den avslutter fail-closed med kode 1 (compose starter den på nytt).
 * IKKE bevist/ikke oppfylt: at feilteksten aldri bærer vert eller port (api-et viser driverens feiltekst, kun hemmeligheter redigeres, så ved `ECONNREFUSED` står vert:port i svaret, se SYSTEM_FLOWS), compose-helsesjekkene og
 * omstartsrekkefølgen, Postgres som faktisk stanses under drift (her mister rollen innlogging), og at Telegram leverer. Ingen kryss-tenant-probe: helse og beredskap er ikke tenant-data.
 */
const flow = defineFlow("OP-06");

const TELEGRAM_TOKEN = `sys-tg-${randomBytes(10).toString("hex")}`;
const TELEGRAM_CHAT_ID = "7300000106";

describe(`${flow.id} helse, beredskap, helse-modus og varsling ved databaseutfall`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let device: OwnerDevice;

  const get = async (baseUrl: string, path: string): Promise<{ status: number; text: string; body: Record<string, unknown> }> => {
    const res = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
  };
  const statusOf = (path: string): Promise<number> => fetch(`${api.baseUrl}${path}`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.status, () => -1);
  const alerts = (): string[] => system.vendors.telegram.sent.map((m) => m.text);
  const databaseAlerts = (): string[] => alerts().filter((t) => t.includes("database:"));

  /** Alle tilkoblingene til runtime-rollen avsluttes og rollen kan ikke logge inn igjen før `restoreDatabase()`. */
  async function cutDatabase(): Promise<void> {
    await system.db.adminPool.query(`ALTER ROLE ${system.db.runtimeUser} NOLOGIN`);
    await system.db.adminPool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [system.db.runtimeUser]);
  }
  const restoreDatabase = async (): Promise<void> => void (await system.db.adminPool.query(`ALTER ROLE ${system.db.runtimeUser} LOGIN`));

  beforeAll(async () => {
    system = await System.create({ label: "op06" });
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    owner = system.db.owner;
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi();
    await system.startWorker({ flags: { JARVIS_WATCHDOG_INTERVAL_MS: "1000", JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN, JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID } });
    device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-op06", kind: "windows" });
    await device.authorize();
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("friskt system: /live, /health og /ready svarer 200 (databasen sjekkes), chat virker og vakthunden varsler ingenting over flere tikk", async () => {
    for (const path of ["/live", "/health", "/ready"]) {
      const res = await get(api.baseUrl, path);
      expect(res.status, path).toBe(200);
      expect(res.body, path).toMatchObject({ status: "ok", service: "jarvis-api" });
    }
    expect((await get(api.baseUrl, "/ready")).body["checks"]).toEqual({ database: "ok" });
    expect((await device.chat("status")).status).toBe(200);
    await sleep(3_500);
    expect(alerts()).toEqual([]);
  });

  flow.negative("databasen faller bort: /health og /ready blir 503 uten passord, vert eller port i noen av svarene, /live forblir 200, chat nektes, og vakthunden varsler eieren kritisk (én gang) - alt tilbake etterpå", async () => {
    let during: { ready: Awaited<ReturnType<typeof get>>; health: Awaited<ReturnType<typeof get>>; live: number; chat: number };
    await cutDatabase();
    try {
      await until("ready_503_under_utfall", async () => ((await statusOf("/ready")) === 503 ? true : undefined), 20_000, 250);
      const chat = await device.chat("status");
      during = { ready: await get(api.baseUrl, "/ready"), health: await get(api.baseUrl, "/health"), live: await statusOf("/live"), chat: chat.status };
      await until("telegram_varsel_om_databasen", async () => (databaseAlerts().length > 0 ? true : undefined), 30_000, 250);
      // flere tikk mens databasen er borte: identisk varsel undertrykkes (nedkjøling), ikke ett per tikk
      await sleep(4_000);
    } finally {
      await restoreDatabase();
    }
    expect(during.live).toBe(200);
    for (const [path, res] of [["/health", during.health], ["/ready", during.ready]] as const) {
      expect(res.status, path).toBe(503);
      expect(res.body, path).toMatchObject({ status: "unavailable" });
      expect((res.body["checks"] as Record<string, string>)["database"], path).toMatch(/^unavailable:([A-Z0-9_]{2,40}|timeout|error)$/);
      for (const hidden of [system.db.runtimePassword, system.db.runtimeUser, "127.0.0.1", String(system.db.port)]) expect(res.text, `${path} viser ikke passord, rollenavn, vert eller port`).not.toContain(hidden);
    }
    expect(during.chat).toBeGreaterThanOrEqual(400);
    const sent = databaseAlerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^\[critical\] database: /);
    expect(sent[0]).toContain("docs/runbooks/TIER1_RUNBOOKS.md#postgres");
    expect(system.vendors.telegram.sent.every((m) => m.chatId === TELEGRAM_CHAT_ID)).toBe(true);
    expect(sent[0]).not.toContain(system.db.runtimePassword);

    await until("ready_200_igjen", async () => ((await statusOf("/ready")) === 200 ? true : undefined), 30_000, 250);
    expect((await device.chat("status")).status).toBe(200);

    // Utfallet står i loggene til begge prosesser; linjene utfallet gir tillates uttrykkelig (først vist at de faktisk kom, så ingen tillatelse er tom), alt annet er fortsatt en feil.
    const seen = (await system.startupFailures()).join("\n");
    expect(seen).toContain("watchdog_alert_revocation_check_failed");
    expect(seen).toContain("watchdog_alert_freeze_check_failed");
    expect(seen).toContain("route_unhandled_error");
    expect(seen).toContain("readiness_check_failed");
    for (const rule of OUTAGE_STDERR) system.allowStderr(rule);
    expect(await system.startupFailures()).toEqual([]);
  });

  flow.negative("api uten databasekonfig starter i helse-modus: /health svarer, men hver API-rute svarer 503 not_configured (aldri stille suksess)", async () => {
    const bare = await system.startApiWithoutDatabase();
    try {
      expect(bare.proc.output()).toContain("ingen databasekonfig - starter i helse-modus");
      for (const path of ["/live", "/health", "/ready"]) expect((await get(bare.baseUrl, path)).status, path).toBe(200);
      for (const [method, path] of [["POST", "/chat"], ["POST", "/brief"], ["POST", "/executive/query"], ["POST", "/owner/memory-data"], ["PUT", "/tasks/x"]] as const) {
        const res = await fetch(`${bare.baseUrl}${path}`, { method, headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(10_000) });
        expect(res.status, `${method} ${path}`).toBe(503);
        expect(((await res.json()) as { error: string }).error).toBe("not_configured");
      }
      expect((await fetch(`${bare.baseUrl}/finnes-ikke`)).status).toBe(404);
    } finally {
      await bare.proc.stop();
    }
  });

  flow.negative("api MED databasekonfig og død base ved oppstart går ikke i helse-modus: den avslutter fail-closed med kode 1, logger startfeilen og lytter aldri", async () => {
    const { proc, dbPort } = await system.startApiWithDeadDatabase();
    expect(proc.exitInfo()).toEqual({ code: 1, signal: null });
    const output = proc.allOutput();
    const failure = `connect ECONNREFUSED 127.0.0.1:${dbPort}`;
    expect(output).toContain('"msg":"jarvis-api startup_failed"');
    expect(output).toContain(failure);
    expect(output).not.toContain("helse-modus");
    expect(output).not.toContain("jarvis-api listening");
    system.allowStderr({ msg: "jarvis-api startup_failed", match: { error: failure }, reason: "flyten starter bevisst en api mot en død base og viser at den avslutter fail-closed" });
  });

  flow.step("ingen uventet utgående trafikk, ingen hemmeligheter i logg og ingen udekkede feillinjer", async () => {
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`OP-06 timings ${JSON.stringify(system.timings)}`);
  });
});

/** Linjene utfallet gir i api og worker (fra ekte kjøringer), hver smal og med årsak; alt annet på stderr er fortsatt en feil. */
const OUTAGE_STDERR: readonly StderrAllow[] = [
  { msg: "pg_pool_idle_client_error", reason: "flyten kutter selv databasetilkoblingene (rollen mister LOGIN) for å bevise 503 og varsel" },
  { msg: "route_unhandled_error", match: { path: "/chat" }, reason: "chat under utfallet skal feile lukket (500) og feilen logges; ingen annen rute tillates" },
  { msg: "watchdog_alert_revocation_check_failed", match: { failed_open: true }, reason: "varselveien leser tilbakekallinger fail-open når databasen er nede, så eieren får varselet" },
  { msg: "watchdog_alert_freeze_check_failed", match: { ref: "telegram", failed_open: true }, reason: "varselveien leser frys-tilstanden fail-open når databasen er nede, så eieren får varselet" },
  { msg: "watchdog_stuck_tasks_enumeration_failed", reason: "jobbsjekken kan ikke lese tenantene mens databasen er borte og melder selv fra" },
  { msg: "watchdog_alert_suppressed_repeat", reason: "nedkjølingen undertrykker identiske varsler per tikk (det flyten selv beviser)" },
  { msg: "readiness_check_failed", match: { check: "database" }, reason: "beredskapssonden logger selv at databasen er borte (flyten kutter den)" }
];
