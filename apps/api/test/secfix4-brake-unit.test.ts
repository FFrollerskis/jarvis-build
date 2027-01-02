import type { ServerResponse } from "node:http";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTIVE_DRAIN_JOB, EXECUTIVE_DRAIN_LOG_EVERY_MS, ROUTE_CLASSES, SKIPPED_BY_BRAKE, SKIPPED_BY_UNREADABLE_BRAKE, brakeExpandingAction, brakeRegister, classNeedsBrake, decideBrake, executiveDrainTick, parseBrakeRegister, readBrakeState, registerBrakeRoute, routeBrake, underBrake, underBrakeDaily, withBrakeMarker,
  type BrakeReader, type BrakeState, type RouteClass
} from "../src/kill-switch-brake.ts";

/**
 * WP-SECFIX4 enhetstest (ingen database): kjernen i nødbremsen på rutenivå er en REN avgjørelse (klasse x metode x bremsetilstand) + en per-forespørsel-hook (`routeBrake`) + en jobb-omslutning (`underBrake`).
 * Tabellen under er skrevet UAVHENGIG av implementasjonen (forventet utfall per klasse); registeret leses fra den ekte filen `config/security/kill-switch-routes.json`.
 */
const reader = (state: "off" | "on" | "throws", calls: { n: number } = { n: 0 }): BrakeReader => ({
  isActiveDurable: async () => {
    calls.n += 1;
    if (state === "throws") throw new Error("pg down");
    return state === "on";
  }
});
/** `requestId: null` = ingen x-request-id-header (en default-parameter ville ellers svelge `undefined`). */
const fakeRes = (requestId: string | null = "req-1"): ServerResponse => ({ getHeader: (name: string) => (name === "x-request-id" && requestId !== null ? requestId : undefined) }) as unknown as ServerResponse;
const IDENTITY = { tenant_id: "t-1", person_id: "p-1", session_id: "s-1", device_id: "d-1" } as unknown as IdentityContext;
/** F7: eier-porten (i drift `ApiDeps.ownerGate`); i denne testen er eieren personen `p-1`. */
const asOwner = (identity: IdentityContext): boolean => identity.person_id === "p-1";
const recordingPool = (opts: { failConnect?: boolean } = {}): { pool: pg.Pool; queries: Array<{ sql: string; params: unknown[] | undefined }> } => {
  const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const pool = {
    connect: async () => {
      if (opts.failConnect === true) throw new Error("connect failed");
      return { query: async (sql: string, params?: unknown[]) => { queries.push({ sql, params }); return { rows: [], rowCount: 0 }; }, release: () => undefined };
    }
  } as unknown as pg.Pool;
  return { pool, queries };
};

type Expected = "proceed" | "refuse:kill_switch_active" | "refuse:kill_switch_unreadable" | "mark:active" | "mark:unreadable";
/** Forventet utfall per klasse og tilstand. `undefined` (ikke i registeret) følger effect: standard er nekt. */
const TABLE: Record<RouteClass | "unregistered", Record<BrakeState, Expected>> = {
  effect: { off: "proceed", active: "refuse:kill_switch_active", unreadable: "refuse:kill_switch_unreadable" },
  unregistered: { off: "proceed", active: "refuse:kill_switch_active", unreadable: "refuse:kill_switch_unreadable" },
  config: { off: "proceed", active: "mark:active", unreadable: "mark:unreadable" },
  stop: { off: "proceed", active: "proceed", unreadable: "proceed" },
  read: { off: "proceed", active: "proceed", unreadable: "proceed" },
  guarded: { off: "proceed", active: "proceed", unreadable: "proceed" },
  inbound: { off: "proceed", active: "proceed", unreadable: "proceed" },
  exempt: { off: "proceed", active: "proceed", unreadable: "proceed" }
};
const asExpected = (d: ReturnType<typeof decideBrake>): Expected => (d.kind === "proceed" ? "proceed" : d.kind === "refuse" ? (`refuse:${d.reason}` as Expected) : (`mark:${d.state}` as Expected));
const STATES: BrakeState[] = ["off", "active", "unreadable"];

describe("SECFIX4 register: streng parser", () => {
  const minimal = (): Record<string, unknown> => ({
    schema: "jarvis.kill-switch-routes/1",
    routes: [{ route: "POST /a/b", class: "effect", file: "apps/api/src/server.ts", why: "begrunnelse nok" }],
    jobs: [{ job: "x-job", kind: "daily", class: "config", file: "apps/api/src/main.ts", why: "begrunnelse nok" }]
  });

  it("den ekte filen parses, har nøyaktig 7 klasser og de festede tellingene (en omklassifisering er synlig i diffen)", () => {
    const reg = brakeRegister();
    expect([...ROUTE_CLASSES].sort()).toEqual(["config", "effect", "exempt", "guarded", "inbound", "read", "stop"]);
    const count = (m: ReadonlyMap<string, RouteClass>): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const c of m.values()) out[c] = (out[c] ?? 0) + 1;
      return out;
    };
    // WP-UI1 (UI1a): +1 rute (`POST /owner/surfaces`, klasse read): 134 -> 135 og read 47 -> 48 (runbook WPSECFIX4 §2 har de samme tallene).
    // WP-SECFIX20: +1 rute (`POST /voice/session/validate`, klasse read): 135 -> 136 og read 48 -> 49.
    // WP-MC6b: +1 rute (`POST /owner/ai-egress`, klasse stop: kan bare NEKTE en leverandør): 136 -> 137 og stop 9 -> 10.
    // WP-EV4: +2 ruter (`POST /evals/query` klasse read, `POST /evals/mutate` klasse guarded). WP-CI1a: +2 ruter (`POST /owner/experience-ledger`, klasse read; `.../forget`, klasse stop: sletter kun).
    // WP-JX5a: +2 ruter (`POST /telephony/action` og `POST /webhooks/telephony/events`, begge guarded). Samlet: 137 -> 143, read 49 -> 51, stop 10 -> 11 og guarded 31 -> 34.
    // WP-JX7a: +2 ruter (`POST /owner/knowledge-gaps`, klasse read; `.../dismiss`, klasse stop: lukker kun). Samlet: 143 -> 145, read 51 -> 52 og stop 11 -> 12.
    // WP-JX6a: +2 ruter (`POST /owner/identity-profile`, klasse read; `.../write`, klasse config: ren tekst i databasen uten ekstern virkning). 145 -> 147, read 52 -> 53 og config 19 -> 20.
    // WP-MCE1: +2 ruter (`POST /empire/tier` klasse config: kun lesing og avstemming som HEVER i egen database; `POST /empire/tier/change` klasse guarded via policy.authorize). 147 -> 149, config 20 -> 21 og guarded 34 -> 35.
    // WP-CI1b: +1 rute (`POST /owner/experience-ledger/correct`, klasse config: én referanse-hendelse, ingen utvidelse): 149 -> 150 og config 21 -> 22.
    expect(reg.routes.size).toBe(150);
    expect(count(reg.routes)).toEqual({ effect: 10, config: 22, stop: 12, read: 53, guarded: 35, inbound: 9, exempt: 9 });
    // WP-DX3a: +`diagnostic-index-projector` (config: kun skriving i Jarvis' egne diagnosetabeller). WP-CI1a: +`experience-ledger-projector` (effect) og `experience-ledger-retention` (stop: sletter kun).
    // WP-JX5a: +`telephony-sweep` (stop). Samlet: 51 -> 55, effect 13 -> 14, config 11 -> 12 og stop 8 -> 10.
    // WP-JX7a: +`knowledge-gap-detect` (effect) og `knowledge-gap-sweep` (stop: utløper og sletter kun). Samlet: 55 -> 57, effect 14 -> 15 og stop 10 -> 11.
    // WP-WIRE1a: -`device-registry-refresh` (eneste `read`-jobb: kalte en tom metode; tidtakeren er fjernet). Samlet: 57 -> 56 og read 1 -> 0.
    // WP-DX1b: +`experience-event-consumer` (effect: kvitterer utbokshendelser og vekker prosjektoren). Samlet: 56 -> 57 og effect 15 -> 16.
    expect(reg.jobs.size).toBe(57); // 53 i api-prosessen + 4 egne for worker-containeren (SECFIX4b: worker-executive-drain, knowledge-sync-runner, worker-watchdog-tick, worker-watchdog-heartbeat)
    expect(count(reg.jobs)).toEqual({ effect: 16, guarded: 11, config: 12, stop: 11, exempt: 7 });
    expect(brakeRegister()).toBe(reg); // statiske data leses én gang (bremsetilstanden caches aldri)
  });

  it("en minimal gyldig fil parses", () => {
    const reg = parseBrakeRegister(minimal());
    expect(reg.routes.get("POST /a/b")).toBe("effect");
    expect(reg.jobs.get("x-job")).toBe("config");
  });

  it("avviser alt som ikke er fullt gyldig (fail closed ved oppstart): feil skjema, ukjent klasse, duplikat, dårlig rutenøkkel, guarded uten enforced_by, ukjent jobbart, manglende deler", () => {
    const mutate = (fn: (d: Record<string, unknown>) => void): unknown => { const d = minimal(); fn(d); return d; };
    const route = (d: Record<string, unknown>): Record<string, unknown> => (d["routes"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const job = (d: Record<string, unknown>): Record<string, unknown> => (d["jobs"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const bad: Array<[string, unknown]> = [
      ["ikke et objekt", null],
      ["ikke et objekt (streng)", "tekst"],
      ["feil skjema", mutate((d) => { d["schema"] = "annet/1"; })],
      ["routes ikke liste", mutate((d) => { d["routes"] = {}; })],
      ["jobs ikke liste", mutate((d) => { d["jobs"] = "x"; })],
      ["ukjent rute-klasse", mutate((d) => { route(d)["class"] = "safe"; })],
      ["rute-klasse mangler", mutate((d) => { delete route(d)["class"]; })],
      ["duplikat rute", mutate((d) => { (d["routes"] as unknown[]).push({ ...route(d) }); })],
      ["GET-nøkkel", mutate((d) => { route(d)["route"] = "GET /a/b"; })],
      ["uten skråstrek", mutate((d) => { route(d)["route"] = "POST a/b"; })],
      ["store bokstaver i sti", mutate((d) => { route(d)["route"] = "POST /A/b"; })],
      ["sti med spørringsstreng", mutate((d) => { route(d)["route"] = "POST /a/b?x=1"; })],
      ["guarded uten enforced_by", mutate((d) => { route(d)["class"] = "guarded"; })],
      ["guarded med tom enforced_by", mutate((d) => { route(d)["class"] = "guarded"; route(d)["enforced_by"] = ""; })],
      ["ukjent jobbart", mutate((d) => { job(d)["kind"] = "weekly"; })],
      ["ukjent jobb-klasse", mutate((d) => { job(d)["class"] = "maybe"; })],
      ["duplikat jobb", mutate((d) => { (d["jobs"] as unknown[]).push({ ...job(d) }); })],
      ["jobbnavn tomt", mutate((d) => { job(d)["job"] = ""; })]
    ];
    for (const [name, doc] of bad) expect(() => parseBrakeRegister(doc), name).toThrow(/kill_switch_register_invalid/);
  });
});

describe("SECFIX4 avgjørelsen (ren): klasse x metode x tilstand", () => {
  it("TABELLEN holder for hver klasse, hver skrivemetode og hver bremsetilstand (også ukjent metode og tom metode: strengeste)", () => {
    for (const cls of [...ROUTE_CLASSES, undefined] as Array<RouteClass | undefined>) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "PROPFIND", ""]) {
        for (const state of STATES) {
          expect(asExpected(decideBrake(cls, method, state)), `${cls ?? "unregistered"} ${method || "(tom)"} ${state}`).toBe(TABLE[cls ?? "unregistered"][state]);
        }
      }
    }
  });

  it("lesemetoder (GET, HEAD, OPTIONS) er aldri berørt og trenger ikke lese bremsen, uansett klasse", () => {
    for (const cls of [...ROUTE_CLASSES, undefined] as Array<RouteClass | undefined>) {
      for (const method of ["GET", "HEAD", "OPTIONS"]) {
        expect(classNeedsBrake(cls, method), `${cls} ${method}`).toBe(false);
        for (const state of STATES) expect(decideBrake(cls, method, state).kind).toBe("proceed");
      }
    }
  });

  it("bare effect, config og uregistrert leser bremsen (stop/read/guarded/inbound/exempt er uavhengige av den: ingen dobbelthåndtering, ingen utestengelse)", () => {
    const reads = (ROUTE_CLASSES as readonly RouteClass[]).filter((c) => classNeedsBrake(c, "POST")).sort();
    expect(reads).toEqual(["config", "effect"]);
    expect(classNeedsBrake(undefined, "POST")).toBe(true);
  });

  it("EGENSKAP over HELE registeret: hver rute x hver tilstand gir tabellens utfall for dens klasse (effect nektes, config merkes, resten uberørt; AV er alltid uendret)", () => {
    const reg = brakeRegister();
    let effects = 0;
    for (const [key, cls] of reg.routes) {
      const method = key.split(" ")[0] as string;
      if (cls === "effect") effects += 1;
      for (const state of STATES) expect(asExpected(decideBrake(cls, method, state)), `${key} ${state}`).toBe(TABLE[cls][state]);
      expect(decideBrake(cls, method, "off").kind, `${key}: AV er uendret`).toBe("proceed");
    }
    expect(effects).toBe(10);
  });
});

describe("SECFIX4 bremsetilstanden leses fail-closed", () => {
  it("false = off, true = active, kast = unreadable, manglende leser = unreadable, ikke-boolsk svar = unreadable", async () => {
    expect(await readBrakeState(reader("off"))).toBe("off");
    expect(await readBrakeState(reader("on"))).toBe("active");
    expect(await readBrakeState(reader("throws"))).toBe("unreadable");
    expect(await readBrakeState(undefined)).toBe("unreadable");
    expect(await readBrakeState({ isActiveDurable: async () => undefined as unknown as boolean })).toBe("unreadable");
    expect(await readBrakeState({ isActiveDurable: async () => "false" as unknown as boolean })).toBe("unreadable");
  });
});

describe("SECFIX4 routeBrake: per forespørsel, aldri en prosess-cache", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); });
  afterEach(() => { logSpy.mockRestore(); });

  const attempt = async (method: string, path: string, brake: { killSwitch: BrakeReader; pool?: pg.Pool } | undefined, identity?: IdentityContext, ownerGate?: (identity: IdentityContext) => boolean) => {
    const res = fakeRes();
    registerBrakeRoute(res, method, path);
    return { res, out: await routeBrake(brake, res, identity, ownerGate) };
  };

  it("effect-rute: AV slipper gjennom, PÅ gir 503 effect_blocked med KUN error/reason/request_id, ulesbar gir 503 kill_switch_unreadable", async () => {
    expect((await attempt("POST", "/vision/capture/request", { killSwitch: reader("off") })).out).toBeUndefined();
    const on = (await attempt("POST", "/vision/capture/request", { killSwitch: reader("on") })).out;
    expect(on).toEqual({ status: 503, body: { error: "effect_blocked", reason: "kill_switch_active", request_id: "req-1" } });
    const broken = (await attempt("POST", "/vision/capture/request", { killSwitch: reader("throws") })).out;
    expect(broken).toEqual({ status: 503, body: { error: "effect_blocked", reason: "kill_switch_unreadable", request_id: "req-1" } });
  });

  it("uten leser (ApiDeps.emergencyBrake mangler) nektes effect-ruter (fail closed), mens stop/read/guarded/inbound/exempt ikke berøres", async () => {
    expect((await attempt("POST", "/vision/capture/request", undefined)).out?.body.reason).toBe("kill_switch_unreadable");
    for (const path of ["/vision/cameras/remove", "/vision/status", "/tasks/submit", "/webhooks/stripe", "/session/authorize"]) {
      expect((await attempt("POST", path, undefined)).out, path).toBeUndefined();
    }
  });

  it("en skrive-rute som ikke er i registeret nektes med bremsen på (standard er nekt) og slipper gjennom med bremsen av; GET er aldri berørt og leser ikke bremsen", async () => {
    expect((await attempt("POST", "/ukjent/ny-rute", { killSwitch: reader("on") })).out?.body.reason).toBe("kill_switch_active");
    expect((await attempt("DELETE", "/vision/capture/request", { killSwitch: reader("on") })).out?.body.reason).toBe("kill_switch_active");
    expect((await attempt("POST", "/ukjent/ny-rute", { killSwitch: reader("off") })).out).toBeUndefined();
    const calls = { n: 0 };
    expect((await attempt("GET", "/vision/capture/request", { killSwitch: reader("on", calls) })).out).toBeUndefined();
    expect(calls.n).toBe(0);
    // en respons som aldri ble registrert behandles som en uregistrert skrive-rute
    const stray = fakeRes();
    expect((await routeBrake({ killSwitch: reader("on") }, stray))?.body.reason).toBe("kill_switch_active");
  });

  it("brytere som ikke leser bremsen: 0 lesinger for stop/read/guarded/inbound/exempt (selv om leseren ville kastet), 1 lesing for effect og config", async () => {
    const touched = async (path: string): Promise<number> => { const calls = { n: 0 }; await attempt("POST", path, { killSwitch: reader("throws", calls) }); return calls.n; };
    for (const path of ["/vision/cameras/remove", "/vision/status", "/tasks/submit", "/webhooks/stripe", "/session/authorize"]) expect(await touched(path), path).toBe(0);
    for (const path of ["/vision/capture/request", "/vision/cameras/register"]) expect(await touched(path), path).toBe(1);
  });

  it("minst mulig lesing: to kall for SAMME forespørsel gir ÉN lesing og ÉN avgjørelse; hver NYE forespørsel leser på nytt (AV -> PÅ -> AV følges umiddelbart)", async () => {
    const calls = { n: 0 };
    let active = false;
    const killSwitch: BrakeReader = { isActiveDurable: async () => { calls.n += 1; return active; } };
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/vision/capture/request");
    await routeBrake({ killSwitch }, res);
    await routeBrake({ killSwitch }, res);
    expect(calls.n).toBe(1);
    const seen: Array<string | undefined> = [];
    for (const next of [false, true, false, true]) {
      active = next;
      seen.push((await attempt("POST", "/vision/capture/request", { killSwitch })).out?.body.reason);
    }
    expect(seen).toEqual([undefined, "kill_switch_active", undefined, "kill_switch_active"]);
  });

  it("config-rute: PÅ gir ingen nekt, men en markør (active) som withBrakeMarker legger på objektsvar; ulesbar gir unreadable; AV legger ingenting på (svaret er det samme OBJEKTET)", async () => {
    const body = { ok: true, data: { n: 1 } };
    const off = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("off") }, IDENTITY, asOwner);
    expect(off.out).toBeUndefined();
    expect(withBrakeMarker(off.res, body)).toBe(body);
    const on = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("on") }, IDENTITY, asOwner);
    expect(on.out).toBeUndefined();
    expect(withBrakeMarker(on.res, body)).toEqual({ ok: true, data: { n: 1 }, kill_switch: "active" });
    expect(body).toEqual({ ok: true, data: { n: 1 } }); // inngangen muteres aldri
    const broken = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("throws") }, IDENTITY, asOwner);
    expect(withBrakeMarker(broken.res, { ok: true })).toEqual({ ok: true, kill_switch: "unreadable" });
  });

  it("markøren legges KUN på objektsvar fra config-ruter under bremsen: ikke på arrays/tall/null, ikke på effect-nekt, ikke på stop/read-ruter", async () => {
    const on = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("on") }, IDENTITY, asOwner);
    for (const odd of [[1, 2], 7, null, "tekst", undefined]) expect(withBrakeMarker(on.res, odd)).toBe(odd);
    const refused = await attempt("POST", "/vision/capture/request", { killSwitch: reader("on") }, IDENTITY, asOwner);
    expect(withBrakeMarker(refused.res, { error: "x" })).toEqual({ error: "x" });
    for (const path of ["/vision/cameras/remove", "/vision/status"]) {
      const r = await attempt("POST", path, { killSwitch: reader("on") }, IDENTITY, asOwner);
      expect(withBrakeMarker(r.res, { ok: true }), path).toEqual({ ok: true });
    }
    expect(withBrakeMarker(fakeRes(), { ok: true })).toEqual({ ok: true });
  });

  it("config-rute uten emergencyBrake-kobling: ingen nekt og INGEN markør (svarene er byte-like som før); kun effekt- og uregistrerte ruter feiler lukket uten kobling", async () => {
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/vision/cameras/register");
    expect(await routeBrake(undefined, res)).toBeUndefined();
    const body = { ok: true };
    expect(withBrakeMarker(res, body)).toBe(body);
  });

  it("markøren overstyrer aldri et svar som allerede har en kill_switch-nøkkel (også en eksplisitt tom verdi)", async () => {
    const on = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("on") }, IDENTITY, asOwner);
    expect(withBrakeMarker(on.res, { ok: true, kill_switch: "eget" })).toEqual({ ok: true, kill_switch: "eget" });
    expect(withBrakeMarker(on.res, { ok: true, kill_switch: null })).toEqual({ ok: true, kill_switch: null });
  });

  it("en forespørsel uten kjent metode (registrert som undefined) regnes som skriving: effect-ruten nektes med bremsen på", async () => {
    const res = fakeRes();
    registerBrakeRoute(res, undefined, "/vision/capture/request");
    expect((await routeBrake({ killSwitch: reader("on") }, res))?.body.reason).toBe("kill_switch_active");
  });

  it("request_id følger x-request-id-headeren (ellers «unknown»)", async () => {
    const res = fakeRes(null);
    registerBrakeRoute(res, "POST", "/vision/capture/request");
    expect((await routeBrake({ killSwitch: reader("on") }, res))?.body.request_id).toBe("unknown");
  });

  it("F8: avslaget logger NØYAKTIG én linje effect_route_refused_kill_switch (rute, årsak, request_id) fra den EKTE routeBrake; en gjennomslipp, en markør og en stopp-rute logger ingenting (runbook §6 forventer linjen)", async () => {
    const refusedLogs = (): Array<Record<string, unknown>> => logSpy.mock.calls
      .map((c: unknown[]) => { try { return JSON.parse(String(c[0])) as Record<string, unknown>; } catch { return {}; } })
      .filter((l: Record<string, unknown>) => l["msg"] === "effect_route_refused_kill_switch");
    await attempt("POST", "/vision/capture/request", { killSwitch: reader("on") }, IDENTITY);
    expect(refusedLogs()).toEqual([{ msg: "effect_route_refused_kill_switch", route: "POST /vision/capture/request", reason: "kill_switch_active", request_id: "req-1" }]);
    await attempt("POST", "/vision/capture/request", { killSwitch: reader("throws") }, IDENTITY);
    expect(refusedLogs()).toHaveLength(2);
    expect(refusedLogs()[1]).toEqual({ msg: "effect_route_refused_kill_switch", route: "POST /vision/capture/request", reason: "kill_switch_unreadable", request_id: "req-1" });
    await attempt("POST", "/vision/capture/request", { killSwitch: reader("off") });
    await attempt("POST", "/vision/cameras/register", { killSwitch: reader("on") }, IDENTITY, asOwner);
    await attempt("POST", "/vision/cameras/remove", { killSwitch: reader("on") });
    expect(refusedLogs(), "ingen logglinje uten avslag").toHaveLength(2);
    expect(JSON.stringify(refusedLogs()), "loggen bærer ingen identitet").not.toMatch(/p-1|t-1|s-1|d-1/);
  });

  it("nektelsen revideres (tool.denied, DENY, reason, action = metode + sti) i aktørens tenant når pool og identitet finnes; en revisjonsfeil endrer ALDRI avgjørelsen", async () => {
    const { pool, queries } = recordingPool();
    const out = (await attempt("POST", "/vision/capture/request", { killSwitch: reader("on"), pool }, IDENTITY)).out;
    expect(out?.body.reason).toBe("kill_switch_active");
    const audit = queries.find((q) => /INSERT INTO audit_events/.test(q.sql));
    expect(audit).toBeDefined();
    expect(audit?.params).toEqual(expect.arrayContaining(["t-1", "p-1", "tool.denied", "DENY", "kill_switch_active", "api_route", "POST /vision/capture/request"]));
    expect(queries.some((q) => /set_config\('jarvis\.tenant_id'/.test(q.sql) && (q.params ?? [])[0] === "t-1")).toBe(true);

    const failing = recordingPool({ failConnect: true });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const still = (await attempt("POST", "/vision/capture/request", { killSwitch: reader("on"), pool: failing.pool }, IDENTITY)).out;
    errSpy.mockRestore();
    expect(still).toEqual({ status: 503, body: { error: "effect_blocked", reason: "kill_switch_active", request_id: "req-1" } });
  });

  it("ingen revisjon uten pool eller uten identitet (dev-ruten /worker/tick har ingen grant), og ingen revisjon når ruten slippes gjennom", async () => {
    const { pool, queries } = recordingPool();
    expect((await attempt("POST", "/worker/tick", { killSwitch: reader("on"), pool })).out?.body.reason).toBe("kill_switch_active");
    expect((await attempt("POST", "/vision/capture/request", { killSwitch: reader("on") }, IDENTITY)).out?.body.reason).toBe("kill_switch_active");
    expect((await attempt("POST", "/vision/capture/request", { killSwitch: reader("off"), pool }, IDENTITY)).out).toBeUndefined();
    expect(queries).toEqual([]);
  });
});

describe("SECFIX4 F1b brakeExpandingAction: håndterer-bremse for en handling som utvider tilgang på en multipleksert config-rute", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); });
  afterEach(() => { logSpy.mockRestore(); });
  const refusedLogs = (): Array<Record<string, unknown>> => logSpy.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l: Record<string, unknown>) => l["msg"] === "effect_route_refused_kill_switch");
  /** Som i server.ts: rutekroken (config-ruten leser og merker) kjører først, deretter håndtereren. */
  const run = async (brake: { killSwitch: BrakeReader; pool?: pg.Pool } | undefined, method = "POST", path = "/owner/identity-links") => {
    const res = fakeRes();
    registerBrakeRoute(res, method, path);
    const hook = await routeBrake(brake, res, IDENTITY, asOwner); // eieren: kroken setter markøren, og håndterer-bremsen skal fjerne den igjen fra avslaget
    const out = await brakeExpandingAction(brake, res, IDENTITY, "link");
    return { res, hook, out };
  };

  it("AV: slipper gjennom; PÅ/ulesbar/manglende kobling: 503 effect_blocked med KUN error/reason/request_id (fail closed som en effekt-rute)", async () => {
    expect((await run({ killSwitch: reader("off") })).out).toBeUndefined();
    expect((await run({ killSwitch: reader("on") })).out).toEqual({ status: 503, body: { error: "effect_blocked", reason: "kill_switch_active", request_id: "req-1" } });
    expect((await run({ killSwitch: reader("throws") })).out?.body.reason).toBe("kill_switch_unreadable");
    expect((await run(undefined)).out?.body.reason).toBe("kill_switch_unreadable");
  });

  it("deler lesingen med rutekroken: ÉN lesing per forespørsel selv om begge kalles; markøren fra config-kroken FJERNES fra det avslåtte svaret (avslaget er byte-likt effekt-rutenes)", async () => {
    const calls = { n: 0 };
    const { res, hook, out } = await run({ killSwitch: reader("on", calls) });
    expect(hook).toBeUndefined();
    expect(out?.status).toBe(503);
    expect(calls.n).toBe(1);
    expect(withBrakeMarker(res, out?.body)).toEqual(out?.body);
    expect(Object.keys(withBrakeMarker(res, out?.body) as object).sort()).toEqual(["error", "reason", "request_id"]);
  });

  it("uten avslag beholdes markøren (forhåndsvisning/tilbakekall/liste virker og bærer kill_switch)", async () => {
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/owner/identity-links");
    await routeBrake({ killSwitch: reader("on") }, res, IDENTITY, asOwner);
    expect(withBrakeMarker(res, { ok: true })).toEqual({ ok: true, kill_switch: "active" });
  });

  it("logglinje og revisjonsrad som for en effekt-rute, med handlingen i nøkkelen (POST /sti#handling); en revisjonsfeil eller manglende pool endrer ikke avslaget", async () => {
    const { pool, queries } = recordingPool();
    expect((await run({ killSwitch: reader("on"), pool })).out?.body.reason).toBe("kill_switch_active");
    expect(refusedLogs()).toEqual([{ msg: "effect_route_refused_kill_switch", route: "POST /owner/identity-links#link", reason: "kill_switch_active", request_id: "req-1" }]);
    const audit = queries.find((q) => /INSERT INTO audit_events/.test(q.sql));
    expect(audit?.params).toEqual(expect.arrayContaining(["t-1", "p-1", "tool.denied", "DENY", "kill_switch_active", "api_route", "POST /owner/identity-links#link"]));
    const failing = recordingPool({ failConnect: true });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await run({ killSwitch: reader("on"), pool: failing.pool })).out?.status).toBe(503);
    errSpy.mockRestore();
    expect((await run({ killSwitch: reader("on") })).out?.status).toBe(503);
  });

  it("en lesemetode leser aldri bremsen via håndtereren (GET), og en uregistrert respons behandles som en uregistrert POST", async () => {
    const calls = { n: 0 };
    const res = fakeRes();
    registerBrakeRoute(res, "GET", "/owner/identity-links");
    expect(await brakeExpandingAction({ killSwitch: reader("on", calls) }, res, IDENTITY, "link")).toBeUndefined();
    expect(calls.n).toBe(0);
    expect((await brakeExpandingAction({ killSwitch: reader("on") }, fakeRes(), IDENTITY, "link"))?.body.reason).toBe("kill_switch_active");
    expect(refusedLogs().at(-1)?.["route"]).toBe("POST (uregistrert)#link");
  });
});

describe("SECFIX4 F7: kill_switch-markøren er kun for eieren (porten er ApiDeps.ownerGate; ingen identitet eller ingen port gir ingen markør)", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); });
  afterEach(() => { logSpy.mockRestore(); });

  type Gate = (identity: IdentityContext) => boolean;
  const CONFIG_ROUTE = "/vision/cameras/register";
  const EFFECT_ROUTE = "/vision/capture/request";
  const DELEGATED = { ...IDENTITY, delegation_id: "del-1" } as unknown as IdentityContext;
  const OTHER_PERSON = { ...IDENTITY, person_id: "p-2" } as unknown as IdentityContext;
  const OTHER_DEVICE = { ...IDENTITY, person_id: "p-2", device_id: "d-2" } as unknown as IdentityContext;
  /** Som den ekte porten (`resolveAuthorityMode(...) === "SOVEREIGN"`): eier-personen og INGEN delegasjon. */
  const strictOwner: Gate = (identity) => identity.person_id === "p-1" && identity.delegation_id === undefined;

  const configCall = async (state: "on" | "throws" | "off", identity: IdentityContext | undefined, gate: Gate | undefined) => {
    const res = fakeRes();
    registerBrakeRoute(res, "POST", CONFIG_ROUTE);
    const out = await routeBrake({ killSwitch: reader(state) }, res, identity, gate);
    return { out, body: withBrakeMarker(res, { ok: true }) as unknown };
  };

  it("eieren får markøren (active når bremsen er på, unreadable når den ikke kan leses, ingen når den er av), og porten kalles med forespørselens EGEN identitet kun når det finnes noe å merke", async () => {
    const seen: IdentityContext[] = [];
    const gate: Gate = (identity) => { seen.push(identity); return strictOwner(identity); };
    expect((await configCall("on", IDENTITY, gate)).body).toEqual({ ok: true, kill_switch: "active" });
    expect((await configCall("throws", IDENTITY, gate)).body).toEqual({ ok: true, kill_switch: "unreadable" });
    expect((await configCall("off", IDENTITY, gate)).body).toEqual({ ok: true });
    expect(seen).toEqual([IDENTITY, IDENTITY]);
    expect(seen[0]).toBe(IDENTITY);
  });

  it("ikke-eier, delegert og en annen persons enhet får INGEN markør (ruten virker likevel: ingen nekt, og svaret er det samme objektet)", async () => {
    for (const [name, identity] of [["annen person", OTHER_PERSON], ["delegert", DELEGATED], ["annen persons enhet", OTHER_DEVICE]] as const) {
      for (const state of ["on", "throws"] as const) {
        const call = await configCall(state, identity, strictOwner);
        expect(call.out, `${name} ${state}: ruten nektes ikke`).toBeUndefined();
        expect(call.body, `${name} ${state}: ingen markør`).toEqual({ ok: true });
        expect(Object.keys(call.body as object), `${name} ${state}`).toEqual(["ok"]);
      }
    }
    const res = fakeRes();
    registerBrakeRoute(res, "POST", CONFIG_ROUTE);
    await routeBrake({ killSwitch: reader("on") }, res, OTHER_PERSON, strictOwner);
    const body = { ok: true };
    expect(withBrakeMarker(res, body)).toBe(body);
  });

  it("ingen identitet, ingen port, en port som kaster og en port som ikke svarer nøyaktig true gir INGEN markør og ingen kast (fail closed), og porten kalles ikke uten identitet", async () => {
    const spy = vi.fn(strictOwner);
    const noIdentity = await configCall("on", undefined, spy);
    expect(noIdentity.out).toBeUndefined();
    expect(noIdentity.body).toEqual({ ok: true });
    expect(spy).not.toHaveBeenCalled();
    const cases: Array<[string, Gate | undefined]> = [
      ["ingen port", undefined],
      ["porten kaster", () => { throw new Error("gate down"); }],
      ["porten svarer 1", (() => 1) as unknown as Gate],
      ["porten svarer «true»", (() => "true") as unknown as Gate],
      ["porten svarer undefined", (() => undefined) as unknown as Gate],
      ["porten svarer false", () => false]
    ];
    for (const [name, gate] of cases) {
      for (const state of ["on", "throws"] as const) {
        const call = await configCall(state, IDENTITY, gate);
        expect(call.out, `${name} ${state}`).toBeUndefined();
        expect(call.body, `${name} ${state}`).toEqual({ ok: true });
      }
    }
  });

  it("avslaget på en effekt-rute er UENDRET for alle (eier, ikke-eier, delegert, ingen identitet, ingen port, port som kaster): ikke-eier får 503 før en eventuell 403, og porten brukes aldri på et avslag", async () => {
    const spy = vi.fn(strictOwner);
    const cases: Array<[string, IdentityContext | undefined, Gate | undefined]> = [
      ["eier", IDENTITY, spy],
      ["annen person", OTHER_PERSON, spy],
      ["delegert", DELEGATED, spy],
      ["ingen identitet", undefined, spy],
      ["ingen port", OTHER_PERSON, undefined],
      ["porten kaster", OTHER_PERSON, () => { throw new Error("gate down"); }]
    ];
    for (const [state, reason] of [["on", "kill_switch_active"], ["throws", "kill_switch_unreadable"]] as const) {
      for (const [name, identity, gate] of cases) {
        const res = fakeRes();
        registerBrakeRoute(res, "POST", EFFECT_ROUTE);
        const out = await routeBrake({ killSwitch: reader(state) }, res, identity, gate);
        expect(out, `${name} ${state}`).toEqual({ status: 503, body: { error: "effect_blocked", reason, request_id: "req-1" } });
        expect(Object.keys(out?.body ?? {}).sort(), `${name} ${state}`).toEqual(["error", "reason", "request_id"]);
        expect(withBrakeMarker(res, out?.body), `${name} ${state}: avslaget har aldri markør`).toEqual(out?.body);
      }
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("stopp-, lese- og styrte ruter får aldri markør, heller ikke for eieren (kun config-ruter merkes)", async () => {
    for (const path of ["/vision/cameras/remove", "/vision/status", "/tasks/submit", "/webhooks/stripe", "/session/authorize"]) {
      const res = fakeRes();
      registerBrakeRoute(res, "POST", path);
      await routeBrake({ killSwitch: reader("on") }, res, IDENTITY, strictOwner);
      expect(withBrakeMarker(res, { ok: true }), path).toEqual({ ok: true });
    }
  });
});

describe("SECFIX4 underBrake: planlagte kjøringer", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); });
  afterEach(() => { logSpy.mockRestore(); vi.useRealTimers(); });
  const logged = (): Array<Record<string, unknown>> => logSpy.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l: Record<string, unknown>) => l["msg"] === "sweep_skipped_kill_switch");

  it("AV: jobben kjører nøyaktig én gang, resultatet avventes og en feil fra jobben forplanter seg uendret (DailyScheduler sin retry-semantikk er uberørt)", async () => {
    let ran = 0;
    // F5: svaret sier om jobben KJØRTE (true) - en DailyScheduler-jobb bruker det til å skille en vanlig fullføring fra en hoppet kjøring.
    await expect(underBrake(reader("off"), "t-off", async () => { ran += 1; })).resolves.toBe(true);
    expect(ran).toBe(1);
    await expect(underBrake(reader("off"), "t-off-err", async () => { throw new Error("jobb feilet"); })).rejects.toThrow("jobb feilet");
    expect(logged()).toEqual([]);
  });

  it("PÅ: jobben kjører IKKE, kallet fullfører normalt (ingen retry) og svarer false (hoppet), og EN logglinje navngir jobben og årsaken", async () => {
    let ran = 0;
    await expect(underBrake(reader("on"), "t-on", async () => { ran += 1; })).resolves.toBe(false);
    expect(ran).toBe(0);
    expect(logged()).toEqual([{ msg: "sweep_skipped_kill_switch", job: "t-on", reason: "kill_switch_active" }]);
  });

  it("ulesbar bryter eller manglende leser: jobben hoppes over (fail closed), uten å kaste, og svaret er false", async () => {
    let ran = 0;
    await expect(underBrake(reader("throws"), "t-unreadable", async () => { ran += 1; })).resolves.toBe(false);
    await expect(underBrake(undefined, "t-undefined", async () => { ran += 1; })).resolves.toBe(false);
    expect(ran).toBe(0);
    expect(logged().map((l) => [l["job"], l["reason"]])).toEqual([["t-unreadable", "kill_switch_unreadable"], ["t-undefined", "kill_switch_unreadable"]]);
  });

  it("underBrakeDaily: en jobb som kjørte gir `undefined` (vanlig fullføring), og feil fra jobben forplanter seg uendret (scheduleren bokfører et feilet forsøk som før)", async () => {
    let ran = 0;
    await expect(underBrakeDaily(reader("off"), "t-d-off", async () => { ran += 1; })).resolves.toBeUndefined();
    expect(ran).toBe(1);
    await expect(underBrakeDaily(reader("off"), "t-d-off-err", async () => { throw new Error("jobb feilet"); })).rejects.toThrow("jobb feilet");
    expect(logged()).toEqual([]);
  });

  it("utfallene en hoppet daglig jobb gir scheduleren er faste, frosne objekter med nøyaktig disse verdiene (ingen deling mellom «PÅ» og «ulesbar»)", () => {
    expect(SKIPPED_BY_BRAKE).toEqual({ skipped: "kill_switch" });
    expect(SKIPPED_BY_UNREADABLE_BRAKE).toEqual({ skipped: "kill_switch_unreadable" });
    expect(Object.isFrozen(SKIPPED_BY_BRAKE)).toBe(true);
    expect(Object.isFrozen(SKIPPED_BY_UNREADABLE_BRAKE)).toBe(true);
    expect(SKIPPED_BY_BRAKE).not.toBe(SKIPPED_BY_UNREADABLE_BRAKE);
  });

  it("underBrakeDaily: bremsen PÅ gir utfallet «kill_switch»; en bryter som ikke kan leses (kaster, mangler, ugyldig svar, intet svar innen fristen) gir «kill_switch_unreadable»; jobben kjører aldri, og loggen sier samme årsak", async () => {
    let ran = 0;
    const run = async (): Promise<void> => { ran += 1; };
    await expect(underBrakeDaily(reader("on"), "t-d-on", run)).resolves.toBe(SKIPPED_BY_BRAKE);
    await expect(underBrakeDaily(reader("throws"), "t-d-throws", run)).resolves.toBe(SKIPPED_BY_UNREADABLE_BRAKE);
    await expect(underBrakeDaily(undefined, "t-d-undefined", run)).resolves.toBe(SKIPPED_BY_UNREADABLE_BRAKE);
    await expect(underBrakeDaily({ isActiveDurable: async () => "ja" as unknown as boolean }, "t-d-invalid", run)).resolves.toBe(SKIPPED_BY_UNREADABLE_BRAKE);
    await expect(underBrakeDaily({ isActiveDurable: () => new Promise<boolean>(() => undefined) }, "t-d-hung", run, { readTimeoutMs: 20 })).resolves.toBe(SKIPPED_BY_UNREADABLE_BRAKE);
    expect(ran).toBe(0);
    expect(logged().map((l) => [l["job"], l["reason"]])).toEqual([
      ["t-d-on", "kill_switch_active"], ["t-d-throws", "kill_switch_unreadable"], ["t-d-undefined", "kill_switch_unreadable"], ["t-d-invalid", "kill_switch_unreadable"], ["t-d-hung", "kill_switch_unreadable"]
    ]);
  });

  it("underBrakeDaily og underBrake er ÉN kjerne: samme logglinje, samme demper (også et dempet hopp gir riktig utfall), og samme nullstilling når jobben kjører", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const opts = { logEveryMs: 60_000 };
    const outcomes = [
      await underBrakeDaily(reader("on"), "t-d-core", async () => undefined, opts), // logges
      await underBrakeDaily(reader("on"), "t-d-core", async () => undefined, opts), // dempet, men fortsatt riktig utfall
      await underBrake(reader("on"), "t-d-core", async () => undefined, opts), // dempet av den DELTE demperen (samme jobb)
      await underBrakeDaily(reader("throws"), "t-d-core", async () => undefined, opts) // dempet, og årsaken er likevel «ulesbar»
    ];
    expect(outcomes).toEqual([SKIPPED_BY_BRAKE, SKIPPED_BY_BRAKE, false, SKIPPED_BY_UNREADABLE_BRAKE]);
    expect(logged().filter((l) => l["job"] === "t-d-core")).toEqual([{ msg: "sweep_skipped_kill_switch", job: "t-d-core", reason: "kill_switch_active" }]);
    await expect(underBrakeDaily(reader("off"), "t-d-core", async () => undefined, opts)).resolves.toBeUndefined(); // kjører: nullstiller demperen
    await underBrakeDaily(reader("throws"), "t-d-core", async () => undefined, opts);
    expect(logged().filter((l) => l["job"] === "t-d-core").map((l) => l["reason"])).toEqual(["kill_switch_active", "kill_switch_unreadable"]);
  });

  it("hver kjøring leser bremsen på nytt: AV -> PÅ -> AV gir kjør, hopp over, kjør (ingen cache; frigjøring virker på neste tikk)", async () => {
    let active = false;
    const killSwitch: BrakeReader = { isActiveDurable: async () => active };
    const trace: string[] = [];
    const answers: boolean[] = [];
    for (const next of [false, true, false]) {
      active = next;
      answers.push(await underBrake(killSwitch, "t-seq", async () => { trace.push("kjørte"); }));
      if (next) trace.push("hoppet");
    }
    expect(trace).toEqual(["kjørte", "hoppet", "kjørte"]);
    expect(answers).toEqual([true, false, true]);
  });

  it("logglinjen kan dempes for hyppige jobber (logEveryMs): første hopp logges, senere hopp innenfor vinduet ikke, og etter vinduet logges det igjen; uten vindu logges hvert hopp", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const on = reader("on");
    const answers: boolean[] = [];
    for (let i = 0; i < 3; i += 1) answers.push(await underBrake(on, "t-throttled", async () => undefined, { logEveryMs: 60_000 }));
    expect(logged().filter((l) => l["job"] === "t-throttled")).toHaveLength(1);
    expect(answers, "også de dempede hoppene svarer «hoppet» (false)").toEqual([false, false, false]);
    vi.setSystemTime(new Date("2026-01-01T00:01:01Z"));
    answers.push(await underBrake(on, "t-throttled", async () => undefined, { logEveryMs: 60_000 }));
    expect(logged().filter((l) => l["job"] === "t-throttled")).toHaveLength(2);
    for (let i = 0; i < 3; i += 1) answers.push(await underBrake(on, "t-always", async () => undefined));
    expect(logged().filter((l) => l["job"] === "t-always")).toHaveLength(3);
    expect(answers).toEqual([false, false, false, false, false, false, false]);
  });

  it("F6: demperen nullstilles når jobben faktisk kjører (en NY pause logges selv innenfor vinduet), to hopp rett etter hverandre gir én linje, og vinduets grense er eksakt", async () => {
    vi.useFakeTimers();
    const T0 = Date.parse("2026-01-01T00:00:00Z");
    const WINDOW = 900_000; // samme vindu som executive-drain
    vi.setSystemTime(T0);
    let active = true;
    let ran = 0;
    const killSwitch: BrakeReader = { isActiveDurable: async () => active };
    const job = "t-f6-window";
    const call = () => underBrake(killSwitch, job, async () => { ran += 1; }, { logEveryMs: WINDOW });
    const lines = () => logged().filter((l) => l["job"] === job).length;

    await call(); // PÅ: første hopp logges
    vi.setSystemTime(T0 + 2_000);
    await call(); // PÅ igjen rett etter: dempet
    expect(lines()).toBe(1);

    active = false;
    vi.setSystemTime(T0 + 4_000);
    await expect(call()).resolves.toBe(true); // AV: jobben kjører
    expect(ran).toBe(1);

    active = true;
    vi.setSystemTime(T0 + 6_000);
    await call(); // PÅ igjen, fortsatt innenfor 15 minutter fra første logglinje: den nye pausen logges likevel
    expect(lines()).toBe(2);
    await call(); // og to hopp rett etter hverandre gir fortsatt bare én linje
    expect(lines()).toBe(2);

    vi.setSystemTime(T0 + 6_000 + WINDOW - 1);
    await call(); // ett millisekund før vinduet er over: dempet
    expect(lines()).toBe(2);
    vi.setSystemTime(T0 + 6_000 + WINDOW);
    await call(); // nøyaktig ett vindu etter siste logglinje: logges
    expect(lines()).toBe(3);
    expect(ran).toBe(1);
  });
});

describe("SECFIX4 F8: executive-drain-tikket (api-prosessens egen drenering): demperen og feilhåndteringen testes direkte, med falsk klokke", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); });
  afterEach(() => { logSpy.mockRestore(); vi.useRealTimers(); });
  const skipLines = (): Array<Record<string, unknown>> => logSpy.mock.calls
    .map((c: unknown[]) => { try { return JSON.parse(String(c[0])) as Record<string, unknown>; } catch { return {}; } })
    .filter((l: Record<string, unknown>) => l["msg"] === "sweep_skipped_kill_switch" && l["job"] === EXECUTIVE_DRAIN_JOB);
  /** `setInterval`-tikket er fire-and-forget: la hele løftekjeden (bremselesing, `run`, `catch`) bli ferdig. */
  const flush = async (): Promise<void> => { for (let i = 0; i < 100; i += 1) await Promise.resolve(); };

  it("navn og vindu: jobben heter som i registeret (effect), og hopp-loggen demmes til høyst én linje per 15 minutter", () => {
    expect(EXECUTIVE_DRAIN_JOB).toBe("executive-drain");
    expect(brakeRegister().jobs.get(EXECUTIVE_DRAIN_JOB)).toBe("effect");
    expect(EXECUTIVE_DRAIN_LOG_EVERY_MS).toBe(900_000);
  });

  it("med bremsen PÅ gir 450 tikk à 2 sekunder (15 minutter) ÉN logglinje og ingen drenering; neste tikk etter vinduet logger igjen (ingen linje hvert 2. sekund)", async () => {
    vi.useFakeTimers();
    const T0 = Date.parse("2026-01-01T00:00:00Z");
    vi.setSystemTime(T0);
    let active = false;
    let drained = 0;
    const errors: unknown[] = [];
    const tick = executiveDrainTick({ isActiveDurable: async () => active }, async () => { drained += 1; }, (err) => errors.push(err));
    tick(); // AV: dreneringen kjører (og nullstiller demperen fra en tidligere test)
    await flush();
    expect(drained).toBe(1);
    expect(skipLines()).toEqual([]);

    active = true;
    for (let i = 1; i <= 450; i += 1) {
      vi.setSystemTime(T0 + i * 2_000);
      tick();
      await flush();
    }
    expect(drained, "bremsen PÅ: ingen drenering").toBe(1);
    expect(skipLines(), "450 tikk innenfor ett vindu gir ÉN linje").toEqual([{ msg: "sweep_skipped_kill_switch", job: "executive-drain", reason: "kill_switch_active" }]);

    vi.setSystemTime(T0 + 2_000 + EXECUTIVE_DRAIN_LOG_EVERY_MS - 1);
    tick();
    await flush();
    expect(skipLines(), "ett millisekund før vinduet er over: fortsatt dempet").toHaveLength(1);
    vi.setSystemTime(T0 + 2_000 + EXECUTIVE_DRAIN_LOG_EVERY_MS);
    tick();
    await flush();
    expect(skipLines(), "nøyaktig ett vindu etter første linje: ny linje").toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it("bremsen AV: hvert tikk dreneres; en ulesbar bryter hopper over (fail closed) uten feil; en NY pause rett etter en drenering logges umiddelbart (demperen nullstilles)", async () => {
    vi.useFakeTimers();
    const T0 = Date.parse("2026-02-01T00:00:00Z");
    vi.setSystemTime(T0);
    let mode: "off" | "on" | "throws" = "off";
    let drained = 0;
    const errors: unknown[] = [];
    const killSwitch: BrakeReader = { isActiveDurable: async () => { if (mode === "throws") throw new Error("pg down"); return mode === "on"; } };
    const tick = executiveDrainTick(killSwitch, async () => { drained += 1; }, (err) => errors.push(err));
    for (let i = 0; i < 3; i += 1) { vi.setSystemTime(T0 + i * 2_000); tick(); await flush(); }
    expect(drained).toBe(3);
    mode = "throws";
    vi.setSystemTime(T0 + 6_000);
    tick();
    await flush();
    expect(drained).toBe(3);
    expect(skipLines().map((l) => l["reason"])).toEqual(["kill_switch_unreadable"]);
    mode = "off";
    vi.setSystemTime(T0 + 8_000);
    tick();
    await flush();
    expect(drained).toBe(4);
    mode = "on";
    vi.setSystemTime(T0 + 10_000);
    tick();
    await flush();
    expect(skipLines().map((l) => l["reason"]), "ny pause innenfor 15 minutter fra forrige linje: logges likevel").toEqual(["kill_switch_unreadable", "kill_switch_active"]);
    expect(errors).toEqual([]);
  });

  it("en feil fra dreneringen gis til feilbehandleren og blir ALDRI en uhåndtert avvisning (et intervall må ikke velte prosessen); tikket kaster ikke og returnerer ingenting", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const errors: unknown[] = [];
      const boom = new Error("drain feilet");
      const tick = executiveDrainTick({ isActiveDurable: async () => false }, async () => { throw boom; }, (err) => errors.push(err));
      expect(tick()).toBeUndefined();
      await new Promise<void>((done) => setImmediate(done));
      await new Promise<void>((done) => setImmediate(done));
      expect(errors, "feilen nådde feilbehandleren").toEqual([boom]);
      expect(unhandled, "ingen uhåndtert avvisning").toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("SECFIX4b: dreneringen får `mayContinue`, en NY lesing av bremsen (samme jobb og demper): AV = true, PÅ og ulesbar = false, og hoppene gir ÉN dempet logglinje (ikke én per spørsmål)", async () => {
    let mode: "off" | "on" | "throws" = "off";
    const killSwitch: BrakeReader = { isActiveDurable: async () => { if (mode === "throws") throw new Error("pg down"); return mode === "on"; } };
    const asks: boolean[] = [];
    const errors: unknown[] = [];
    const tick = executiveDrainTick(killSwitch, async (mayContinue) => {
      asks.push(await mayContinue());
      mode = "on";
      asks.push(await mayContinue());
      mode = "throws";
      asks.push(await mayContinue());
      mode = "off";
      asks.push(await mayContinue());
    }, (err) => errors.push(err));
    tick();
    await flush();
    expect(asks).toEqual([true, false, false, true]);
    expect(skipLines().map((l) => l["reason"]), "første hopp logges, det neste innenfor vinduet dempes").toEqual(["kill_switch_active"]);
    expect(errors).toEqual([]);
  });
});

describe("SECFIX4 F9: begrunnelse og port i registeret håndheves ved oppstart (ikke bare av vakttesten), og markøren legges kun på rene objekter", () => {
  const baseDoc = (): Record<string, unknown> => ({
    schema: "jarvis.kill-switch-routes/1",
    routes: [{ route: "POST /a/b", class: "read", file: "apps/api/src/server.ts" }],
    jobs: [{ job: "x-job", kind: "daily", class: "read", file: "apps/api/src/main.ts" }]
  });
  const withRoute = (entry: Record<string, unknown>): unknown => ({ ...baseDoc(), routes: [{ route: "POST /a/b", file: "apps/api/src/server.ts", ...entry }] });
  const withJob = (entry: Record<string, unknown>): unknown => ({ ...baseDoc(), jobs: [{ job: "x-job", kind: "daily", file: "apps/api/src/main.ts", ...entry }] });
  const NO_WHY: Array<[string, Record<string, unknown>]> = [["mangler", {}], ["tom", { why: "" }], ["blank", { why: "   " }], ["ikke en streng", { why: 7 }], ["null", { why: null }]];

  it("en `effect`- eller `exempt`-RUTE uten begrunnelse (mangler, tom, blank, ikke en streng) avvises ved oppstart; med en begrunnelse parses den", () => {
    for (const cls of ["effect", "exempt"]) {
      for (const [name, why] of NO_WHY) expect(() => parseBrakeRegister(withRoute({ class: cls, ...why })), `rute ${cls}: why ${name}`).toThrow(/kill_switch_register_invalid: .*uten why/);
      expect(parseBrakeRegister(withRoute({ class: cls, why: "en begrunnelse" })).routes.get("POST /a/b"), cls).toBe(cls);
    }
  });

  it("en `exempt`-JOBB uten begrunnelse avvises; en `effect`-JOBB trenger både begrunnelse og port", () => {
    for (const [name, why] of NO_WHY) {
      expect(() => parseBrakeRegister(withJob({ class: "exempt", ...why })), `exempt-jobb: why ${name}`).toThrow(/kill_switch_register_invalid: .*uten why/);
      expect(() => parseBrakeRegister(withJob({ class: "effect", gate: "underBrake", ...why })), `effect-jobb: why ${name}`).toThrow(/kill_switch_register_invalid: .*uten why/);
    }
    expect(parseBrakeRegister(withJob({ class: "exempt", why: "en begrunnelse" })).jobs.get("x-job")).toBe("exempt");
    expect(parseBrakeRegister(withJob({ class: "effect", why: "en begrunnelse", gate: "underBrake" })).jobs.get("x-job")).toBe("effect");
  });

  it("en `effect`-JOBB uten `gate: \"underBrake\"` (mangler, annen verdi, feil type, feil bokstaver) avvises; en effect-RUTE og andre jobbklasser trenger ingen port", () => {
    const gates: Array<[string, Record<string, unknown>]> = [["mangler", {}], ["tom", { gate: "" }], ["annen verdi", { gate: "none" }], ["feil bokstaver", { gate: "underbrake" }], ["feil type", { gate: true }], ["null", { gate: null }]];
    for (const [name, gate] of gates) {
      expect(() => parseBrakeRegister(withJob({ class: "effect", why: "en begrunnelse", ...gate })), `effect-jobb: gate ${name}`).toThrow(/kill_switch_register_invalid: .*gate/);
    }
    expect(parseBrakeRegister(withRoute({ class: "effect", why: "en begrunnelse" })).routes.get("POST /a/b"), "en rute har ingen gate").toBe("effect");
    for (const cls of ["config", "stop", "read"]) expect(parseBrakeRegister(withJob({ class: cls })).jobs.get("x-job"), `${cls}-jobb uten gate`).toBe(cls);
  });

  it("kravene er ikke strammet for mer enn nødvendig: de andre klassene trenger verken `why` eller `gate` (`guarded` krever fortsatt `enforced_by`)", () => {
    for (const cls of ["config", "stop", "read", "inbound"]) {
      expect(parseBrakeRegister(withRoute({ class: cls })).routes.get("POST /a/b"), `rute ${cls}`).toBe(cls);
      expect(parseBrakeRegister(withJob({ class: cls })).jobs.get("x-job"), `jobb ${cls}`).toBe(cls);
    }
    expect(parseBrakeRegister(withRoute({ class: "guarded", enforced_by: "gateway.execute" })).routes.get("POST /a/b")).toBe("guarded");
    expect(() => parseBrakeRegister(withRoute({ class: "guarded" }))).toThrow(/guarded uten enforced_by/);
  });

  it("withBrakeMarker: KUN rene objekter (literal, eller uten prototype) får markøren; en klasseinstans, Date, Map og et objekt med `toJSON` returneres som SAMME verdi med uendret serialisering (en spredning ville mistet prototype og `toJSON`)", async () => {
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/vision/cameras/register");
    expect(await routeBrake({ killSwitch: reader("on") }, res, IDENTITY, asOwner)).toBeUndefined();
    class Reply {
      constructor(readonly ok: boolean) {}
      describe(): string { return "svar"; }
    }
    const instance = new Reply(true);
    const date = new Date(0);
    const map = new Map([["a", 1]]);
    const withToJson = { ok: true, toJSON: () => ({ serialisert: true }) };
    for (const odd of [instance, date, map, withToJson]) expect(withBrakeMarker(res, odd)).toBe(odd);
    expect(withBrakeMarker(res, instance).describe(), "prototypen er bevart").toBe("svar");
    expect(JSON.stringify(withBrakeMarker(res, withToJson))).toBe(JSON.stringify({ serialisert: true }));
    expect(JSON.stringify(withBrakeMarker(res, date))).toBe(JSON.stringify(date));
    expect(JSON.stringify(withBrakeMarker(res, map))).toBe(JSON.stringify(map));
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { ok: true });
    expect(JSON.stringify(withBrakeMarker(res, bare)), "et objekt uten prototype er et rent objekt").toBe(JSON.stringify({ ok: true, kill_switch: "active" }));
    expect(JSON.stringify(withBrakeMarker(res, { ok: true, data: { n: 1 } }))).toBe(JSON.stringify({ ok: true, data: { n: 1 }, kill_switch: "active" }));
  });
});
