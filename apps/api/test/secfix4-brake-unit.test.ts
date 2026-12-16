import type { ServerResponse } from "node:http";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROUTE_CLASSES, SKIPPED_BY_BRAKE, brakeExpandingAction, brakeRegister, classNeedsBrake, decideBrake, parseBrakeRegister, readBrakeState, registerBrakeRoute, routeBrake, skippedUnlessRan, underBrake, withBrakeMarker,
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
    expect(reg.routes.size).toBe(134);
    expect(count(reg.routes)).toEqual({ effect: 10, config: 19, stop: 9, read: 47, guarded: 31, inbound: 9, exempt: 9 });
    expect(reg.jobs.size).toBe(46);
    expect(count(reg.jobs)).toEqual({ effect: 11, guarded: 11, config: 10, stop: 8, exempt: 5, read: 1 });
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

  const attempt = async (method: string, path: string, brake: { killSwitch: BrakeReader; pool?: pg.Pool } | undefined, identity?: IdentityContext) => {
    const res = fakeRes();
    registerBrakeRoute(res, method, path);
    return { res, out: await routeBrake(brake, res, identity) };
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
    const off = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("off") });
    expect(off.out).toBeUndefined();
    expect(withBrakeMarker(off.res, body)).toBe(body);
    const on = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("on") });
    expect(on.out).toBeUndefined();
    expect(withBrakeMarker(on.res, body)).toEqual({ ok: true, data: { n: 1 }, kill_switch: "active" });
    expect(body).toEqual({ ok: true, data: { n: 1 } }); // inngangen muteres aldri
    const broken = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("throws") });
    expect(withBrakeMarker(broken.res, { ok: true })).toEqual({ ok: true, kill_switch: "unreadable" });
  });

  it("markøren legges KUN på objektsvar fra config-ruter under bremsen: ikke på arrays/tall/null, ikke på effect-nekt, ikke på stop/read-ruter", async () => {
    const on = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("on") });
    for (const odd of [[1, 2], 7, null, "tekst", undefined]) expect(withBrakeMarker(on.res, odd)).toBe(odd);
    const refused = await attempt("POST", "/vision/capture/request", { killSwitch: reader("on") });
    expect(withBrakeMarker(refused.res, { error: "x" })).toEqual({ error: "x" });
    for (const path of ["/vision/cameras/remove", "/vision/status"]) {
      const r = await attempt("POST", path, { killSwitch: reader("on") });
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
    const on = await attempt("POST", "/vision/cameras/register", { killSwitch: reader("on") });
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
    const hook = await routeBrake(brake, res, IDENTITY);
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
    await routeBrake({ killSwitch: reader("on") }, res, IDENTITY);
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

  it("F5 skippedUnlessRan: en jobb som kjørte gir `undefined` (vanlig fullføring), en hoppet jobb gir utfallet scheduleren bokfører som hoppet (aldri som en vanlig fullføring)", () => {
    expect(skippedUnlessRan(true)).toBeUndefined();
    expect(skippedUnlessRan(false)).toEqual({ skipped: "kill_switch" });
    expect(SKIPPED_BY_BRAKE).toEqual({ skipped: "kill_switch" });
    expect(Object.isFrozen(SKIPPED_BY_BRAKE)).toBe(true);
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
