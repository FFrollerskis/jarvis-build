import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SecurityEventsFlagInvalidError, type SecurityEvent } from "@jarvis/contracts";
import { NoopSecurityEventRecorder, SECURITY_ALERT_CHANNEL_ENV, SecurityEventRecorder, createPool } from "@jarvis/core";
import {
  MC_SECURITY_EVENTS_OFF, SECURITY_OUTBOX_SWEEP_MS, SecurityEventsStartupError, assertSecurityEventSchema, mcSecurityEventsOrExit, startMcSecurityEvents, type McSecurityEventsRuntime
} from "../src/mc-security-events.ts";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "../../../modules/core/test/support/dx1-db.ts";
import { syntheticAccount, syntheticCredential, syntheticRecipient, syntheticSender } from "../../../modules/core/test/support/mc13a-fixtures.ts";

/**
 * WP-MC13a K8 (mot ekte Postgres 16 der det trengs): flagg og oppstart. Bevist her: (A) kildevakter: nøyaktig ÉN oppstartslinje i main.ts (etter runtime-rolle-sjekken og gatewayen, før serveren lytter), worker og server.ts er uendret, og flagget leses i
 * nøyaktig ÉN fil; (B) flagg AV (usatt, tom, `false`) er ren main-atferd: ingen databasebruk, ingen timer, ingen logg, ingen kanal, ingen hemmelighetsleverandør (differensial); (C) en ugyldig verdi nekter oppstart med en kode (aldri verdien);
 * (D) skjemavakten (tabeller og rettigheter) feiler lukket med navn; (E) PÅ: recorder + uavhengig kanal + utboks-sveip virker sammen (stubbet fetch, ingen nettverk), en kanal som ikke er klar stopper ikke oppstarten men meldes.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const read = (rel: string): string => codeOf(readFileSync(resolve(REPO, rel), "utf8"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;
const NAMES = SECURITY_ALERT_CHANNEL_ENV;
// syntetiske verdier BYGGET VED KJØRING (repoet er offentlig: ingen literal som ligner et telefonnummer eller en nøkkel)
const RECIPIENT = syntheticRecipient();
const SENDER = syntheticSender();
const ACCOUNT = syntheticAccount();
const CREDENTIAL = syntheticCredential();
const smsEnv = (): Record<string, string> => ({ [NAMES.kind]: "sms", [NAMES.recipient]: RECIPIENT, [NAMES.sender]: SENDER, [NAMES.account]: ACCOUNT, [NAMES.credential]: CREDENTIAL });
const ZERO = { attempted: 0, delivered: 0, failed: 0, deferred: 0, abandoned: 0, stalled: 0, scheduled: 0, codes: [], intents: [] };
const ON = { JARVIS_MC_SECEVENTS: "true" };
const leaks = (text: string): string[] => [RECIPIENT, SENDER, ACCOUNT, CREDENTIAL].filter((v) => text.includes(v));

describe("A: kildevakter", () => {
  const MAIN = read("apps/api/src/main.ts");
  const CALL = "await mcSecurityEventsOrExit(pool, owner.tenant_id, readSecretProvider);";

  it("main.ts: ÉN import og ÉN oppstartslinje, etter runtime-rolle-sjekken og ToolGateway (hemmelighetsleverandøren finnes da) og før serveren lytter; flagget leses aldri rått der", () => {
    expect(count(MAIN, /import \{ mcSecurityEventsOrExit \} from "\.\/mc-security-events\.ts";/g)).toBe(1);
    expect(count(MAIN, /mcSecurityEventsOrExit\(/g)).toBe(1);
    expect(MAIN).toContain(CALL);
    expect(MAIN.indexOf("await assertRuntimeRoleSafe(pool);")).toBeLessThan(MAIN.indexOf(CALL));
    expect(MAIN.indexOf("new ToolGateway(")).toBeLessThan(MAIN.indexOf(CALL));
    expect(MAIN.indexOf(CALL)).toBeLessThan(MAIN.indexOf("server.listen("));
    expect(MAIN).not.toMatch(/JARVIS_MC_SECEVENTS|securityEventsFlagState|securityEventsEnabled|MC_SECEVENTS_ENV/);
  });

  it("linjen står rett ETTER Google-sjekken som avslutter gateway-oppsettet (kommentarlinjer ikke medregnet), aldri mellom `readSecretProvider` og gateway-konstruksjonen (ua3-vakten)", () => {
    expect(count(MAIN, /await primeGoogleDriveCredentialCheck\(\(ref\) => readSecretProvider\.get\(ref\)\);\n\s*await mcSecurityEventsOrExit\(pool, owner\.tenant_id, readSecretProvider\);\n/g)).toBe(1);
    expect(MAIN.indexOf("const readSecretProvider = ")).toBeLessThan(MAIN.indexOf("new ToolGateway("));
    expect(MAIN.indexOf("new ToolGateway(")).toBeLessThan(MAIN.indexOf(CALL));
  });

  it("worker-main.ts og server.ts er uendret av pakken: ingen recorder, ingen flagg, ingen rute", () => {
    for (const rel of ["apps/api/src/worker-main.ts", "apps/api/src/server.ts"]) {
      const src = read(rel);
      expect(src, rel).not.toMatch(/mcSecurityEventsOrExit|mc-security-events|JARVIS_MC_SECEVENTS|SecurityEventRecorder|security_events|security-events|securityEvents/);
    }
  });

  it("flagget leses i nøyaktig ÉN kildefil (apps/api/src/mc-security-events.ts via securityEventsFlagState); kontrakten definerer det, ingen annen kode i apps, modules eller packages leser det", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist") continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) {
          const text = codeOf(readFileSync(full, "utf8"));
          if (/securityEventsFlagState\(|securityEventsEnabled\(|MC_SECEVENTS_ENV|env\[\s*["']JARVIS_MC_SECEVENTS["']\s*\]|env\.JARVIS_MC_SECEVENTS/.test(text)) offenders.push(full.slice(REPO.length + 1));
        }
      }
    };
    for (const root of ["apps", "modules", "packages"]) for (const pkg of readdirSync(join(REPO, root))) if (statSync(join(REPO, root, pkg)).isDirectory() && statSync(join(REPO, root, pkg, "src"), { throwIfNoEntry: false })?.isDirectory()) walk(join(REPO, root, pkg, "src"));
    expect(offenders.sort()).toEqual(["apps/api/src/mc-security-events.ts", "packages/contracts/src/security-event.ts"]);
  });

  it("de seks nye miljønavnene står i api-manifestet og IKKE i worker (api-only), og nøkkelen står aldri i en runtime-tjeneste utenom api", () => {
    const src = readFileSync(resolve(REPO, "infra/local/service-env.mjs"), "utf8");
    const compose = readFileSync(resolve(REPO, "infra/local/docker-compose.yml"), "utf8");
    const names = ["JARVIS_MC_SECEVENTS", ...Object.values(NAMES)];
    expect(names).toHaveLength(6);
    for (const n of names) {
      expect(count(src, new RegExp(`"${n}"`, "g")), `${n} i service-env.mjs`).toBe(1);
      expect(count(compose, new RegExp(`^ {6}${n}: `, "gm")), `${n} i compose`).toBe(1);
    }
    const apiBlock = compose.slice(compose.indexOf("\n  api:\n"), compose.indexOf("\n  worker:\n"));
    const outside = compose.replace(apiBlock, "");
    for (const n of names) {
      expect(apiBlock, n).toContain(`${n}: "\${${n}:-}"`);
      expect(outside, n).not.toContain(n);
    }
  });

  it(".env.example dokumenterer flagget og de fem kanalvariablene (kommentert, uten verdier)", () => {
    const example = readFileSync(resolve(REPO, ".env.example"), "utf8");
    for (const n of ["JARVIS_MC_SECEVENTS", ...Object.values(NAMES)]) expect(example, n).toMatch(new RegExp(`^# ${n}=`, "m"));
    expect(example).toMatch(/^# JARVIS_MC_SECEVENTS=true$/m);
    for (const n of Object.values(NAMES)) expect(example, n).toMatch(new RegExp(`^# ${n}=$`, "m"));
  });
});

describe("B: flagg AV er ren main-atferd (differensial: ingen database, ingen timer, ingen logg, ingen kanal)", () => {
  const explode = new Proxy({}, { get() { throw new Error("databasen skal ikke røres uten flagget"); } }) as unknown as pg.Pool;
  afterEach(() => vi.restoreAllMocks());

  it("usatt, tom og `false` gir samme frosne no-op-runtime; ingenting rører noe", async () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")].map((s) => s.mockImplementation(() => undefined));
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    const provider = { get: vi.fn() };
    const lines: Record<string, unknown>[] = [];
    for (const env of [{}, { JARVIS_MC_SECEVENTS: "" }, { JARVIS_MC_SECEVENTS: "false" }, { ...smsEnv() }, { ...smsEnv(), JARVIS_MC_SECEVENTS: "false" }]) {
      const rt = await startMcSecurityEvents({ pool: explode, platformTenantId: "t-x", env, secretProvider: provider, log: (l) => lines.push(l) });
      expect(rt, JSON.stringify(Object.keys(env))).toBe(MC_SECURITY_EVENTS_OFF);
      expect(rt.enabled).toBe(false);
      expect(rt.recorder.enabled).toBe(false);
      expect(rt.recorder).toBeInstanceOf(NoopSecurityEventRecorder);
    }
    expect(timers).not.toHaveBeenCalled();
    for (const s of logs) expect(s).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(provider.get).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    expect(Object.isFrozen(MC_SECURITY_EVENTS_OFF)).toBe(true);
    expect(() => MC_SECURITY_EVENTS_OFF.stop()).not.toThrow();
    vi.unstubAllGlobals();
  });

  it("no-op-fasaden skriver ingenting og rører ingen database (record, dispatchPending, flushDeliveries), og endrer-metodene avviser", async () => {
    const r = await MC_SECURITY_EVENTS_OFF.recorder.record({ vilkårlig: "objekt" }, { boundTenantId: "t" });
    expect(r).toEqual({ status: "disabled", alerts: [], intents: [], delivery: ZERO });
    expect(await MC_SECURITY_EVENTS_OFF.recorder.dispatchPending()).toEqual(ZERO);
    await expect(MC_SECURITY_EVENTS_OFF.recorder.flushDeliveries()).resolves.toBeUndefined();
    await expect(MC_SECURITY_EVENTS_OFF.recorder.acknowledgeAlert("t", "a", { kind: "person", ref: "p" }, "reviewed_benign", "bevis")).rejects.toThrow(/security_events_disabled/);
    await expect(MC_SECURITY_EVENTS_OFF.recorder.resolveAlert("t", "a", { kind: "person", ref: "p" }, "reviewed_benign", "bevis")).rejects.toThrow(/security_events_disabled/);
  });

  it("mcSecurityEventsOrExit uten flagg avslutter aldri og returnerer det samme no-op-runtime-et", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    expect(await mcSecurityEventsOrExit(explode, "t-x", undefined, {})).toBe(MC_SECURITY_EVENTS_OFF);
    expect(await mcSecurityEventsOrExit(explode, "t-x", undefined, { JARVIS_MC_SECEVENTS: "false" })).toBe(MC_SECURITY_EVENTS_OFF);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("C: en ugyldig flaggverdi nekter oppstart med en kode, aldri verdien", () => {
  const explode = new Proxy({}, { get() { throw new Error("databasen skal ikke røres før flagget er gyldig"); } }) as unknown as pg.Pool;
  afterEach(() => vi.restoreAllMocks());
  const secretLike = ["ghp", "_", "abcdefghijklmnop"].join("");
  const invalid = ["TRUE", "True", " true", "true ", "1", "0", "yes", "no", "on", "off", "enabled", "tru", "truee", "FALSE", "False", "null", "undefined", secretLike];

  it("hver ugyldig verdi kaster SecurityEventsFlagInvalidError med NØYAKTIG samme faste melding (verdien er ikke en del av den), og ingenting rørte databasen", async () => {
    const messages = new Set<string>();
    for (const value of invalid) {
      let thrown: unknown;
      try {
        await startMcSecurityEvents({ pool: explode, platformTenantId: "t-x", env: { JARVIS_MC_SECEVENTS: value } });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, JSON.stringify(value)).toBeInstanceOf(SecurityEventsFlagInvalidError);
      expect((thrown as SecurityEventsFlagInvalidError).code).toBe("security_events_flag_invalid");
      messages.add(String((thrown as Error).message));
    }
    expect(messages.size).toBe(1);
    expect([...messages][0]).not.toContain(secretLike);
  });

  it("mcSecurityEventsOrExit avslutter med kode 1 og skriver kun koden (ingen verdi i utdata)", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const value of ["TRUE", secretLike, " true"]) {
      await expect(mcSecurityEventsOrExit(explode, "t-x", undefined, { JARVIS_MC_SECEVENTS: value })).rejects.toThrow("exit:1");
    }
    expect(exit).toHaveBeenCalledTimes(3);
    const written = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(written).toContain("security_events_flag_invalid_refusing_to_start");
    expect(written).toContain("security_events_flag_invalid");
    expect(written).not.toContain(secretLike);
    expect(written).not.toMatch(/TRUE/);
  });
});

describe("D: skjemavakten feiler lukket med navn (tabeller og rettigheter)", () => {
  const fakePool = (rows: Array<{ tbl: string; priv: string; present: boolean; granted: boolean }>): Pick<pg.Pool, "query"> => ({ query: () => Promise.resolve({ rows }) } as unknown as Pick<pg.Pool, "query">);
  const ALL = (over: Partial<Record<string, { present?: boolean; granted?: boolean }>> = {}): Array<{ tbl: string; priv: string; present: boolean; granted: boolean }> =>
    [["security_events", "SELECT"], ["security_events", "INSERT"], ["security_alerts", "SELECT"], ["security_alerts", "INSERT"], ["security_alerts", "UPDATE"]].map(([tbl, priv]) => ({ tbl: tbl as string, priv: priv as string, present: over[tbl as string]?.present ?? true, granted: over[tbl as string]?.granted ?? true }));

  it("alt på plass = ingen feil", async () => {
    await expect(assertSecurityEventSchema(fakePool(ALL()))).resolves.toBeUndefined();
  });
  it("manglende tabell = schema_missing med tabellnavn (sortert, uten duplikater)", async () => {
    await expect(assertSecurityEventSchema(fakePool(ALL({ security_alerts: { present: false, granted: false } })))).rejects.toMatchObject({ name: "SecurityEventsStartupError", code: "schema_missing", names: ["security_alerts"] });
    await expect(assertSecurityEventSchema(fakePool(ALL({ security_alerts: { present: false }, security_events: { present: false } })))).rejects.toMatchObject({ code: "schema_missing", names: ["security_alerts", "security_events"] });
  });
  it("manglende rettighet = privilege_missing med `tabell:rettighet`", async () => {
    await expect(assertSecurityEventSchema(fakePool(ALL({ security_events: { granted: false } })))).rejects.toMatchObject({ code: "privilege_missing", names: ["security_events:SELECT", "security_events:INSERT"] });
  });
  it("et uventet antall rader (en katalogspørring som ikke svarer som forventet) = schema_missing", async () => {
    await expect(assertSecurityEventSchema(fakePool(ALL().slice(0, 3)))).rejects.toBeInstanceOf(SecurityEventsStartupError);
    await expect(assertSecurityEventSchema(fakePool([]))).rejects.toBeInstanceOf(SecurityEventsStartupError);
  });
});

let db: Dx1Db;
let npPool: pg.Pool;
beforeAll(async () => {
  db = await startDx1Db("mc13a-startup");
  await db.adminPool.query("CREATE ROLE jarvis_mc13_np LOGIN PASSWORD 'pw3' NOSUPERUSER NOBYPASSRLS");
  npPool = createPool({ host: "127.0.0.1", port: db.port, database: "jarvis_test", user: "jarvis_mc13_np", password: "pw3" });
  npPool.on("error", () => undefined);
  await seedDx1Tenants(db.adminPool, [{ tenant_id: "t-st-owner", person_id: "p-st-owner" }, { tenant_id: "t-st-a", person_id: "p-st-a" }]);
}, 240_000);
afterAll(async () => {
  await npPool?.end();
  await db?.stop();
}, 120_000);

const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length > 0) stops.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const started = async (args: Parameters<typeof startMcSecurityEvents>[0]): Promise<McSecurityEventsRuntime> => {
  const rt = await startMcSecurityEvents(args);
  stops.push(rt.stop);
  return rt;
};
const respond = (status: number, body: unknown): { calls: Array<{ url: string; body: string }>; fn: typeof fetch } => {
  const calls: Array<{ url: string; body: string }> = [];
  return { calls, fn: (async (url: unknown, init?: RequestInit) => { calls.push({ url: String(url), body: String(init?.body ?? "") }); return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); }) as typeof fetch };
};
let seq = 0;
const recovery = (tenant: string): SecurityEvent => {
  seq += 1;
  return {
    schema_version: 1, event_id: `00000000-0000-4000-b000-${String(seq).padStart(12, "0")}`, scope: { kind: "org", tenant_id: tenant }, actor: { kind: "person", ref: "p-st-actor" }, action: "recovery.request", risk: "high", reason: "recovery_requested",
    source: "identity_provider", occurred_at: new Date(Date.now() - 1_000).toISOString(), correlation_id: `corr-st-${seq}`
  };
};

describe("E: flagg PÅ: skjemavakt mot ekte database, recorder + uavhengig kanal + utboks-sveip", () => {
  it("skjemavakten mot den ekte runtime-rollen går gjennom; mot en rolle uten rettigheter feiler den med navn; mangler tabellen feiler den med navn", async () => {
    await expect(assertSecurityEventSchema(db.appPool)).resolves.toBeUndefined();
    await expect(assertSecurityEventSchema(npPool)).rejects.toMatchObject({
      code: "privilege_missing", names: ["security_events:SELECT", "security_events:INSERT", "security_alerts:SELECT", "security_alerts:INSERT", "security_alerts:UPDATE"]
    });
  });

  it("PÅ med kanalen satt opp: recorderen er ekte, statuslinjen sier `configured` uten verdier, og en kritisk hendelse blir et lagret varsel levert over kanalen (ÉN POST)", async () => {
    const f = respond(201, { sid: "SM0123456789abcdef0123456789abcdef" });
    vi.stubGlobal("fetch", f.fn);
    const lines: Record<string, unknown>[] = [];
    const rt = await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: { ...ON, ...smsEnv() }, log: (l) => lines.push(l), sweepIntervalMs: 3_600_000 });
    expect(rt.enabled).toBe(true);
    expect(rt.recorder.enabled).toBe(true);
    expect(rt.recorder).not.toBeInstanceOf(NoopSecurityEventRecorder);
    expect(lines).toEqual([{ msg: "mc_security_events_enabled", channel: "configured", channel_kind: "sms" }]);
    expect(leaks(JSON.stringify(lines))).toEqual([]);
    const res = await rt.recorder.record(recovery("t-st-a"), { boundTenantId: "t-st-a", delivery: "inline" });
    expect(res.status).toBe("recorded");
    expect(res.delivery).toEqual({ ...ZERO, attempted: 1, delivered: 1 });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Messages.json`);
    const body = new URLSearchParams(f.calls[0]?.body);
    expect(body.get("To")).toBe(RECIPIENT);
    expect(body.get("Body")).toMatch(/^JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: .*; ref: [0-9a-f]{12}$/);
    expect(body.get("Body")).not.toContain("corr-st-"); // korrelasjons-id-en selv når aldri telefonen, kun en hash av den
    const stored = await db.adminPool.query("SELECT count(*)::int AS n FROM security_alerts WHERE tenant_id = 't-st-a' AND notified_at IS NOT NULL");
    expect((stored.rows[0] as { n: number }).n).toBe(1);
  });

  it("PÅ uten kanal: oppstarten stoppes IKKE, statuslinjen og en tydelig advarsel sier hvorfor; hendelsen og varselet lagres og leveringen feiler synlig", async () => {
    const lines: Record<string, unknown>[] = [];
    const rt = await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: ON, log: (l) => lines.push(l), sweepIntervalMs: 3_600_000 });
    expect(lines.map((l) => l["msg"])).toEqual(["mc_security_events_enabled", "mc_security_events_channel_not_ready"]);
    expect(lines[0]).toEqual({ msg: "mc_security_events_enabled", channel: "unconfigured" });
    // K6/D-497: loggteksten sier det som er sant om leveringsmodellen (høy og kritisk gis aldri opp; lavalvor oppgis synlig), ikke «8 forsøk for alle»
    const effect = String(lines[1]?.["effect"]);
    expect(effect).toContain("gis aldri opp");
    expect(effect).toContain("oppgis synlig");
    expect(effect).not.toMatch(/gis opp etter 8/);
    const res = await rt.recorder.record(recovery("t-st-a"), { boundTenantId: "t-st-a", delivery: "inline" });
    expect(res.status).toBe("recorded");
    expect(res.delivery.codes).toEqual(["channel_not_configured"]);
    expect(res.intents).toContain("health_alert");
  });

  it("PÅ krever en bundet tenant: record uten `boundTenantId` avvises (tenant_binding_missing), og en hendelse for en annen tenant enn den bundne avvises (tenant_mismatch)", async () => {
    const rt = await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: ON, log: () => undefined, sweepIntervalMs: 3_600_000 });
    await expect(rt.recorder.record(recovery("t-st-a"), {} as never)).rejects.toMatchObject({ code: "tenant_binding_missing" });
    await expect(rt.recorder.record(recovery("t-st-a"), { boundTenantId: "t-st-owner", delivery: "inline" })).rejects.toMatchObject({ code: "tenant_mismatch" });
  });

  it("PÅ: anerkjenning og løsning er nektet som standard (fail-closed autoritet): oppstarten gir ingen godkjenner, så ingen kan anerkjenne et varsel før hook-pakken kobler en", async () => {
    const f = respond(201, { sid: "SM0123456789abcdef0123456789abcdef" });
    vi.stubGlobal("fetch", f.fn);
    const rt = await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: { ...ON, ...smsEnv() }, log: () => undefined, sweepIntervalMs: 3_600_000 });
    const res = await rt.recorder.record(recovery("t-st-a"), { boundTenantId: "t-st-a", delivery: "inline" });
    const alertId = res.alerts[0]?.alert_id ?? "";
    expect(alertId).not.toBe("");
    await expect(rt.recorder.acknowledgeAlert("t-st-a", alertId, { kind: "person", ref: "p-st-owner" }, "reviewed_benign", "hvilket-som-helst-bevis")).rejects.toMatchObject({ code: "not_authorized" });
    await expect(rt.recorder.resolveAlert("t-st-a", alertId, { kind: "person", ref: "p-st-owner" }, "mitigated", "hvilket-som-helst-bevis")).rejects.toMatchObject({ code: "not_authorized" });
    const row = (await db.adminPool.query("SELECT state FROM security_alerts WHERE alert_id = $1", [alertId])).rows[0] as { state: string };
    expect(row.state).toBe("open");
  });

  it("PÅ med ugyldig kanalkonfigurasjon: statuslinjen har koden (ikke verdien)", async () => {
    const lines: Record<string, unknown>[] = [];
    await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: { ...ON, ...smsEnv(), [NAMES.credential]: "kort" }, log: (l) => lines.push(l), sweepIntervalMs: 3_600_000 });
    expect(lines[0]).toEqual({ msg: "mc_security_events_enabled", channel: "invalid", channel_code: "credential_invalid" });
    expect(JSON.stringify(lines)).not.toContain("kort");
  });

  it("hemmelighetsleverandøren er kanalens andre kilde: miljøet uten kanal og en leverandør med verdier gir en klar kanal", async () => {
    const values = smsEnv();
    const provider = { get: (ref: string): Promise<string | null> => Promise.resolve(values[ref] ?? null) };
    const lines: Record<string, unknown>[] = [];
    await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: ON, secretProvider: provider, log: (l) => lines.push(l), sweepIntervalMs: 3_600_000 });
    expect(lines).toEqual([{ msg: "mc_security_events_enabled", channel: "configured", channel_kind: "sms" }]);
  });

  it("utboks-sveipet: en timer (unref, 60 s som standard) leverer et varsel som feilet, og stop() stopper den", async () => {
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const down = respond(503, { message: "nede" });
    vi.stubGlobal("fetch", down.fn);
    const tenant = "t-st-sweep";
    await seedDx1Tenants(db.adminPool, [{ tenant_id: tenant, person_id: "p-st-sweep" }]);
    const rt = await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: { ...ON, ...smsEnv() }, log: () => undefined, sweepIntervalMs: 50 });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0]?.[1]).toBe(50);
    const first = await rt.recorder.record(recovery(tenant), { boundTenantId: tenant, delivery: "inline" });
    expect(first.delivery.codes).toEqual(["transport_outcome_unknown"]);
    const row = (await db.adminPool.query("SELECT notify_attempts, notify_next_attempt_at IS NOT NULL AS paused FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [tenant])).rows[0] as { notify_attempts: number; paused: boolean };
    expect(row).toEqual({ notify_attempts: 1, paused: true }); // et mislykket forsøk gir pause (ikke en umiddelbar ny sending)
    const up = respond(201, { sid: "SM0123456789abcdef0123456789abcdef" });
    vi.stubGlobal("fetch", up.fn);
    await db.adminPool.query("UPDATE security_alerts SET notify_last_attempt_at = now() - interval '10 minutes', notify_next_attempt_at = NULL, notify_lease_until = NULL WHERE tenant_id = $1", [tenant]);
    let notified = false;
    for (let i = 0; i < 100 && !notified; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      notified = ((await db.adminPool.query("SELECT notified_at IS NOT NULL AS n FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [tenant])).rows[0] as { n: boolean }).n;
    }
    expect(notified, "sveipet leverte varselet").toBe(true);
    expect(up.calls.length).toBeGreaterThanOrEqual(1);
    rt.stop();
    expect(clearSpy).toHaveBeenCalled();
  });

  it("sveipet overlapper aldri seg selv: mens en treg dispatchPending kjører, starter ingen ny; neste kjøring kommer først etter at den forrige er ferdig", async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    vi.spyOn(SecurityEventRecorder.prototype, "dispatchPending").mockImplementation(async () => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 120));
      active -= 1;
      return { ...ZERO, codes: [], intents: [] };
    });
    await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: ON, log: () => undefined, sweepIntervalMs: 10 });
    await new Promise((r) => setTimeout(r, 450));
    expect(maxActive).toBe(1);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("en feil i sveipet logges kun som kode (aldri feilteksten), og sveipet fortsetter å gå", async () => {
    const lines: Record<string, unknown>[] = [];
    let calls = 0;
    vi.spyOn(SecurityEventRecorder.prototype, "dispatchPending").mockImplementation(() => {
      calls += 1;
      return Promise.reject(Object.assign(new Error("tilkobling nede hemmelig-vert"), { code: "08006" }));
    });
    await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: ON, log: (l) => lines.push(l), sweepIntervalMs: 20 });
    await new Promise((r) => setTimeout(r, 250));
    expect(calls).toBeGreaterThanOrEqual(2);
    const failures = lines.filter((l) => l["msg"] === "security_outbox_sweep_failed");
    expect(failures.length).toBeGreaterThanOrEqual(2);
    for (const f of failures) expect(f).toEqual({ msg: "security_outbox_sweep_failed", code: "08006" });
    expect(JSON.stringify(lines)).not.toContain("hemmelig-vert");
  });

  it("sveipet logger KUN når noe skjedde, og da alle tellerne (sendt, levert, feilet, utsatt, oppgitt, fastlåst) med koder og intensjoner, aldri innhold", async () => {
    const lines: Record<string, unknown>[] = [];
    let call = 0;
    vi.spyOn(SecurityEventRecorder.prototype, "dispatchPending").mockImplementation(() => {
      call += 1;
      return Promise.resolve(call === 1 ? { ...ZERO, codes: [], intents: [] } : { ...ZERO, attempted: 2, delivered: 1, failed: 1, deferred: 3, abandoned: 1, stalled: 1, codes: ["transport_outcome_unknown"], intents: ["health_alert" as const] });
    });
    await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: ON, log: (l) => lines.push(l), sweepIntervalMs: 20 });
    await new Promise((r) => setTimeout(r, 200));
    const sweeps = lines.filter((l) => l["msg"] === "security_outbox_sweep");
    expect(sweeps.length).toBeGreaterThanOrEqual(1);
    expect(sweeps[0]).toEqual({ msg: "security_outbox_sweep", attempted: 2, delivered: 1, failed: 1, deferred: 3, abandoned: 1, stalled: 1, codes: ["transport_outcome_unknown"], intents: ["health_alert"] });
    expect(lines.filter((l) => l["msg"] === "security_outbox_sweep" && l["attempted"] === 0)).toEqual([]); // den stille kjøringen (første) ga ingen logglinje
  });

  it("standardperioden er 60 sekunder og timeren er unref (holder aldri prosessen i live)", async () => {
    expect(SECURITY_OUTBOX_SWEEP_MS).toBe(60_000);
    const unref = vi.fn();
    const realSetInterval = globalThis.setInterval;
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      const t = realSetInterval(fn, ms);
      const original = t.unref.bind(t);
      return Object.assign(t, { unref: () => { unref(); return original(); } });
    }) as unknown as typeof setInterval);
    await started({ pool: db.appPool, platformTenantId: "t-st-owner", env: ON, log: () => undefined });
    expect(spy.mock.calls[0]?.[1]).toBe(60_000);
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it("mcSecurityEventsOrExit: en skjemafeil avslutter med kode 1 og navn (aldri verdier); en databasefeil avslutter med SQLSTATE-kode", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(mcSecurityEventsOrExit(npPool, "t-st-owner", undefined, { ...ON, ...smsEnv() })).rejects.toThrow("exit:1");
    const broken = { query: () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED hemmelig-vert"), { code: "08006" })) } as unknown as pg.Pool;
    await expect(mcSecurityEventsOrExit(broken, "t-st-owner", undefined, { ...ON, ...smsEnv() })).rejects.toThrow("exit:1");
    expect(exit).toHaveBeenCalledTimes(2);
    const written = err.mock.calls.map((c) => String(c[0]));
    expect(written[0]).toContain('"code":"privilege_missing"');
    expect(written[0]).toContain("security_events:INSERT");
    expect(written[1]).toContain('"code":"08006"');
    expect(written.join("\n")).not.toContain("hemmelig-vert");
    expect(leaks(written.join("\n"))).toEqual([]);
  });
});
