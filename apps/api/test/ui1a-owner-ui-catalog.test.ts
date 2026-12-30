import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SituationSignalsTransport, situationSignalsToolDefinitions } from "@jarvis/situations";
import { FORBIDDEN_IDENTITY_BODY_KEYS } from "../src/http-guard.ts";
import { OWNER_UI_CONTRACT_VERSION, OWNER_UI_ENDPOINTS, confirmLevel, type OwnerSurface, type OwnerSurfaceAction, type OwnerUiCatalog } from "../src/owner-ui/contract.ts";
import { ROUTES } from "../src/situation-signal-routes.ts";
import { DELEGATE_SESSION_PREFIX, OWNER, TENANT_A, startOwnerUiWorld, type ApiReply, type OwnerUiServer, type OwnerUiWorld } from "./support/owner-ui-harness.ts";

/**
 * WP-UI1 (UI1a): flatekatalogen `POST /owner/surfaces` mot EKTE `createApiServer` + ekte situasjonstjenester + embedded Postgres (app-rolle, FORCE RLS). Bevist: eier-porten (ikke-eier, delegat og annen tenant får 403 UTEN flateinformasjon og
 * med revisjonsrad), flagg-AV-paritet (byte-lik en ukjent rute), `no-store`, redaksjon, «katalog = ruter» for hver flagg-/domenekombinasjon, og at klasse/step-up/angrebarhet/tillit er AVLEDET fra kildene (rutetabellen og
 * verktøydefinisjonene), aldri kopiert: merkene katalogen viser er de serveren selv håndhever.
 */
let world: OwnerUiWorld;
let on: OwnerUiServer;
let noFeedback: OwnerUiServer;
let domainOff: OwnerUiServer;
let emptyList: OwnerUiServer;
let off: OwnerUiServer;

const isUnknownRoute = (r: ApiReply): boolean => r.status === 404 && r.body["error"] === "not_found" && r.body["reason"] === undefined;
const surfaceOf = (r: ApiReply): OwnerSurface => (r.body["data"] as OwnerUiCatalog).surfaces[0] as OwnerSurface;
const catalogOf = (r: ApiReply): OwnerUiCatalog => r.body["data"] as OwnerUiCatalog;

beforeAll(async () => {
  world = await startOwnerUiWorld("ui1acat");
  world.grants.set("owner-signed", world.grant());
  world.grants.set("owner-active", world.grant({ auth_strength: "active", session_id: "s-active" }));
  world.grants.set("owner-voice", world.grant({ channel: "voice", session_id: "s-voice" }));
  world.grants.set("other-signed", world.grant({ person_id: "person-g4-other", session_id: "s-other", device_id: "web-other" }));
  world.grants.set("owner-tenant-b", world.grant({ tenant_id: "tenant-g4-b", session_id: "s-b" }));
  world.grants.set("delegate", world.grant({ session_id: `${DELEGATE_SESSION_PREFIX}-1` }));
  on = await world.listen();
  noFeedback = await world.listen({ situations: "no_feedback" });
  domainOff = await world.listen({ situations: "off" });
  emptyList = await world.listen({ env: { JARVIS_OWNER_UI: "on" } });
  off = await world.listen({ env: {} });
}, 240_000);
afterAll(async () => { await world?.stop(); }, 120_000);
beforeEach(async () => {
  await world.db.reset();
  await world.resetAuditBaseline();
});

describe("katalogruten: eier, grant og kropp", () => {
  it("eieren får katalogen (200, ok: true, kontraktsversjon, ingen lockdown) med cache-control: no-store", async () => {
    const res = await world.call(on.base, "/owner/surfaces", "owner-signed");
    expect(res.status).toBe(200);
    expect(res.body["ok"]).toBe(true);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(catalogOf(res)).toMatchObject({ contract_version: OWNER_UI_CONTRACT_VERSION, lockdown: false, inactive: [] });
    expect(catalogOf(res).surfaces.map((s) => s.id)).toEqual(["situations"]);
  });

  it("katalogen er ren data: den overlever en JSON-runde uendret (ingen funksjoner, ingen HTML)", async () => {
    const res = await world.call(on.base, "/owner/surfaces", "owner-signed");
    const data = catalogOf(res);
    expect(JSON.parse(JSON.stringify(data))).toEqual(data);
    expect(JSON.stringify(data)).not.toMatch(/<[a-z]/i);
    expect(res.text.length).toBeLessThan(80_000);
  });

  it("uten grant 401, ukjent grant 403, GET 404; identitetsfelt og ukjente felt i kroppen gir 400 FØR noe annet", async () => {
    expect((await world.post(on.base, "/owner/surfaces", {})).status).toBe(401);
    expect((await world.call(on.base, "/owner/surfaces", "bogus")).status).toBe(403);
    expect((await fetch(`${on.base}/owner/surfaces`)).status).toBe(404);
    for (const field of FORBIDDEN_IDENTITY_BODY_KEYS) {
      const res = await world.call(on.base, "/owner/surfaces", "owner-signed", { [field]: "x" });
      expect(res.status, field).toBe(400);
      expect(res.body["error"], field).toBe("identity_field_forbidden");
    }
    const unknown = await world.call(on.base, "/owner/surfaces", "owner-signed", { surprise: 1 });
    expect(unknown.status).toBe(400);
    // Katalogruten tar KUN grant_token: ingen av søsterrutenes nøkler (og ingen idempotensnøkkel) slipper gjennom som et «kjent» felt.
    const siblingKeys = [...new Set([...Object.values(ROUTES).flatMap((spec) => [...spec.keys]), "idempotency_key"])];
    expect(siblingKeys.length).toBeGreaterThan(8);
    for (const key of siblingKeys) {
      const res = await world.call(on.base, "/owner/surfaces", "owner-signed", { [key]: "x" });
      expect(res.status, key).toBe(400);
      expect(res.body["reason"], key).toBe("unknown_field");
    }
  });

  it("avvisninger (ingen grant, ukjent grant, ugyldig kropp, ikke-eier) gir ingen uhåndtert feil i serverloggen: aldri et unntak bak et avslag", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    try {
      expect((await world.post(on.base, "/owner/surfaces", {})).status).toBe(401);
      expect((await world.call(on.base, "/owner/surfaces", "bogus")).status).toBe(403);
      expect((await world.call(on.base, "/owner/surfaces", "owner-signed", { surprise: 1 })).status).toBe(400);
      expect((await world.call(on.base, "/owner/surfaces", "other-signed")).status).toBe(403);
      await new Promise((resolve) => setTimeout(resolve, 100)); // et unntak etter svaret logges i neste runde
    } finally {
      spy.mockRestore();
    }
    expect(lines.filter((line) => line.includes("route_unhandled_error"))).toEqual([]);
  });

  it("ikke-eier (annen person), delegat og eierens grant i en ANNEN tenant får 403 owner_required uten flateinformasjon, og hvert avslag revideres (`tool.denied`)", async () => {
    for (const token of ["other-signed", "delegate", "owner-tenant-b"]) {
      const before = (await world.audit("tool.denied")).length;
      const res = await world.call(on.base, "/owner/surfaces", token);
      expect(res.status, token).toBe(403);
      expect(Object.keys(res.body).sort(), token).toEqual(["error", "reason", "request_id"]);
      expect(res.body["error"], token).toBe("owner_required");
      expect(res.text, token).not.toMatch(/situations|surfaces|contract_version|lockdown|inactive/);
      expect(res.headers.get("cache-control"), token).toBeNull();
      if (token !== "owner-tenant-b") {
        const denied = await world.audit("tool.denied");
        expect(denied.length, token).toBe(before + 1);
        expect(denied.at(-1), token).toMatchObject({ decision: "DENY", payload: expect.anything() });
      }
    }
  });

  it("katalogen er ren lesing: ingen step-up (også en usignert økt og talekanal får den), ingen revisjonsrad for en vellykket visning, ingen skriving", async () => {
    for (const token of ["owner-active", "owner-voice"]) {
      const res = await world.call(on.base, "/owner/surfaces", token);
      expect(res.status, token).toBe(200);
    }
    expect((await world.audit("")).filter((r) => r.type.startsWith("situation."))).toEqual([]);
    expect(await world.db.registry.list(TENANT_A, "home")).toEqual([]);
  });
});

describe("flagg AV: byte-lik en ukjent rute (ingen sporbar forskjell)", () => {
  const strip = (r: ApiReply): { status: number; headers: Record<string, string>; body: Record<string, unknown> } => {
    const headers: Record<string, string> = {};
    r.headers.forEach((value, key) => { headers[key] = key === "date" || key === "x-request-id" ? "-" : value; });
    const body = { ...r.body };
    delete body["request_id"];
    return { status: r.status, headers, body };
  };

  it("siden og katalogruten gir samme svar som en ukjent sti når `JARVIS_OWNER_UI` er av (kun request_id kan avvike)", async () => {
    for (const server of [off, await world.listen({ withoutOwner: true })]) {
      const page = await fetch(`${server.base}/owner`);
      const unknownPage = await fetch(`${server.base}/owner-ukjent`);
      expect(page.status).toBe(404);
      expect(strip({ status: page.status, headers: page.headers, body: await page.json() as Record<string, unknown>, text: "" })).toEqual(strip({ status: unknownPage.status, headers: unknownPage.headers, body: await unknownPage.json() as Record<string, unknown>, text: "" }));
      const catalog = await world.call(server.base, "/owner/surfaces", "owner-signed");
      const unknown = await world.call(server.base, "/owner/ukjent", "owner-signed");
      expect(isUnknownRoute(catalog)).toBe(true);
      expect(strip(catalog)).toEqual(strip(unknown));
      // også uten grant og med identitetsfelt: ruten finnes ikke, så ingenting skiller den fra en ukjent sti
      expect(strip(await world.post(server.base, "/owner/surfaces", {}))).toEqual(strip(await world.post(server.base, "/owner/ukjent", {})));
      expect(strip(await world.call(server.base, "/owner/surfaces", "owner-signed", { tenant_id: "x" }))).toEqual(strip(await world.call(server.base, "/owner/ukjent", "owner-signed", { tenant_id: "x" })));
    }
  });

  it("flagg AV: ingen katalogforespørsel skriver revisjon eller leser grant (en ikke-eier får 404, ikke 403: ruten er ikke der)", async () => {
    const res = await world.call(off.base, "/owner/surfaces", "other-signed");
    expect(isUnknownRoute(res)).toBe(true);
    expect(await world.audit("tool.denied")).toEqual([]);
  });

  it("flagg PÅ med tom flateliste: katalogen finnes, men uten flater og uten ‘inactive’ (siden viser «ingen flater aktivert»)", async () => {
    const res = await world.call(emptyList.base, "/owner/surfaces", "owner-signed");
    expect(res.status).toBe(200);
    expect(catalogOf(res)).toMatchObject({ surfaces: [], inactive: [] });
  });
});

describe("«katalog = ruter»: ingen handling i katalogen svarer 404, og katalogen dekker nøyaktig rutene som finnes", () => {
  const reachable = async (server: OwnerUiServer): Promise<string[]> => {
    const out: string[] = [];
    for (const path of Object.keys(ROUTES)) if (!isUnknownRoute(await world.call(server.base, path, "owner-signed"))) out.push(path);
    return out.sort();
  };
  const endpointsOf = (r: ApiReply): string[] => catalogOf(r).surfaces.flatMap((s) => s.actions.map((a) => a.endpoint)).sort();

  it("flagg PÅ, situasjonsrutene montert med tilbakemelding: katalogens endepunkter = rutetabellens nøkler = de som svarer (alle 12), og = den lukkede allowlisten", async () => {
    const res = await world.call(on.base, "/owner/surfaces", "owner-signed");
    const endpoints = endpointsOf(res);
    expect(endpoints).toEqual(Object.keys(ROUTES).sort());
    // Situasjonsdelen av den lukkede listen (UI1b: listen er unionen av alle flater; at HVER rute i den hører til en flate, låses i ui1b-owner-ui-catalog.test.ts).
    expect(endpoints).toEqual([...OWNER_UI_ENDPOINTS].filter((path) => path.startsWith("/situations/")).sort());
    expect(await reachable(on)).toEqual(endpoints);
    expect(new Set(endpoints).size).toBe(12);
  });

  it("uten tilbakemeldingsflagget: de tre tilbakemeldingsrutene er ikke i katalogen og svarer 404, resten er = rutene som svarer (9)", async () => {
    const res = await world.call(noFeedback.base, "/owner/surfaces", "owner-signed");
    const endpoints = endpointsOf(res);
    const feedbackRoutes = Object.entries(ROUTES).filter(([, spec]) => spec.feedback === true).map(([path]) => path);
    expect(feedbackRoutes).toHaveLength(3);
    for (const path of feedbackRoutes) {
      expect(endpoints).not.toContain(path);
      expect(isUnknownRoute(await world.call(noFeedback.base, path, "owner-signed")), path).toBe(true);
    }
    expect(endpoints).toHaveLength(9);
    expect(await reachable(noFeedback)).toEqual(endpoints);
    expect(catalogOf(res).surfaces[0]?.sections.map((s) => s.id)).not.toContain("learning");
  });

  it("flate på listen, men situasjonsrutene ikke montert: ingen handlinger, `inactive: domain_disabled`, og alle rutene svarer 404 (aldri en handling som peker på en rute som ikke finnes)", async () => {
    const res = await world.call(domainOff.base, "/owner/surfaces", "owner-signed");
    expect(catalogOf(res)).toMatchObject({ surfaces: [], inactive: [{ id: "situations", reason: "domain_disabled" }] });
    expect(await reachable(domainOff)).toEqual([]);
  });

  it("hver handling i katalogen kan faktisk nås: ingen 404 `not_found` for eierens grant (en tom kropp gir 200 eller en domenefeil, aldri en ukjent rute)", async () => {
    const res = await world.call(on.base, "/owner/surfaces", "owner-signed");
    for (const action of surfaceOf(res).actions) {
      const probe = await world.call(on.base, action.endpoint, "owner-signed");
      expect(isUnknownRoute(probe), action.id).toBe(false);
      expect([200, 400], `${action.id}: ${probe.status}`).toContain(probe.status);
    }
  });
});

describe("avledning: klasse, step-up, angrebarhet, tillit og bekreftelsesnivå følger kildene (L6/L7)", () => {
  const tools = situationSignalsToolDefinitions(new SituationSignalsTransport({} as never), { feedback: true });
  let surface: OwnerSurface;
  beforeAll(async () => { surface = surfaceOf(await world.call(on.base, "/owner/surfaces", "owner-signed")); });

  const byEndpoint = (path: string): OwnerSurfaceAction => surface.actions.find((a) => a.endpoint === path) as OwnerSurfaceAction;

  it("hver handling har klasse, angrebarhet og angre-tekst fra verktøydefinisjonen, og step-up fra rutetabellen (owner_write)", () => {
    for (const [path, spec] of Object.entries(ROUTES)) {
      const action = byEndpoint(path);
      const tool = tools.find((t) => t.tool_id === "situations" && t.action === spec.action);
      expect(tool, spec.action).toBeDefined();
      expect(action.capability_class, spec.action).toBe(tool?.capability_class);
      expect(action.reversible, spec.action).toBe(tool?.reversible);
      expect(action.step_up, spec.action).toBe(spec.access === "owner_write");
      expect(action.mode, spec.action).toBe(spec.access === "owner_read" ? "read" : "write");
      if (action.mode === "write") expect(action.rollback_no, spec.action).toBe(tool?.rollback_procedure);
      else expect(action.rollback_no, spec.action).toBeUndefined();
      expect(action.confirm, spec.action).toBe(confirmLevel(action.mode, action.capability_class, action.destructive));
    }
  });

  it("bekreftelsesnivå: lesing ingen; ALL skriving minst dialog; fjern/tilbakestill og klasse D skrevet; ingen skriving er ‘ingen bekreftelse’", () => {
    for (const action of surface.actions) {
      if (action.mode === "read") expect(action.confirm, action.id).toBe("none");
      else expect(["dialog", "typed"], action.id).toContain(action.confirm);
      if (action.capability_class === "D") expect(action.confirm, action.id).toBe("typed");
      if (/(^|\.)(remove|reset|delete|clear)(_|$)/.test(action.id)) {
        expect(action.destructive, action.id).toBe(true);
        expect(action.confirm, action.id).toBe("typed");
      }
    }
    expect(byEndpoint("/situations/signals/subscriptions/remove")).toMatchObject({ confirm: "typed", destructive: true, typed_confirm: { flag_key: "confirm", echo_key: "confirm_subscription_id", echo_field: "subscription_id" } });
    expect(byEndpoint("/situations/signals/rule-tuning/reset")).toMatchObject({ confirm: "typed", destructive: true, typed_confirm: { echo_field: "rule_key" } });
    for (const path of ["/situations/signals/subscriptions/subscribe", "/situations/signals/subscriptions/set-enabled", "/situations/signals/quiet-bypass", "/situations/signals/feedback"]) {
      expect(byEndpoint(path), path).toMatchObject({ confirm: "dialog", destructive: false, mode: "write", step_up: true });
    }
  });

  it("feiltekster for domenekoder ved 404: kun på abonnementets radhandlinger og simuleringen, med kodene rutene svarer med (den ekte serveren bevises i flyttesten)", () => {
    const own = surface.actions.filter((a) => a.error_texts !== undefined).map((a) => [a.id, Object.keys(a.error_texts ?? {})]).sort(([a], [b]) => String(a).localeCompare(String(b)));
    expect(own).toEqual([
      ["situations.simulate", ["situation_not_found"]],
      ["situations.subscriptions.remove", ["subscription_not_found"]],
      ["situations.subscriptions.set_enabled", ["subscription_not_found"]]
    ]);
    for (const action of surface.actions) for (const text of Object.values(action.error_texts ?? {})) expect(text.length > 0 && text.length <= 300, action.id).toBe(true);
  });

  it("tilliten: modelltekst og kildetekst er `untrusted`, øvrige svar `internal`", () => {
    expect(byEndpoint("/situations/signals/assessments").output_trust).toBe("untrusted");
    expect(byEndpoint("/situations/signals/log").output_trust).toBe("untrusted");
    expect(byEndpoint("/situations/signals/status").output_trust).toBe("internal");
  });

  it("innholdsregler: unike id-er, seksjonene peker på handlinger som finnes, auto-last kun lesing uten påkrevde felt, forhåndsvisning/rad-binding peker på lesing", () => {
    const ids = surface.actions.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    const byId = new Map(surface.actions.map((a) => [a.id, a] as const));
    for (const section of surface.sections) {
      for (const id of section.action_ids) expect(byId.has(id), id).toBe(true);
      for (const id of section.auto_load) {
        const action = byId.get(id) as OwnerSurfaceAction;
        expect(section.action_ids, id).toContain(id);
        expect(action.mode, id).toBe("read");
        expect(action.fields.filter((f) => f.required && f.default === undefined), id).toEqual([]);
      }
    }
    for (const action of surface.actions) {
      if (action.preview_action !== undefined) expect(byId.get(action.preview_action)?.mode, action.id).toBe("read");
      if (action.row_binding !== undefined) {
        expect(byId.get(action.row_binding.source_action)?.mode, action.id).toBe("read");
        for (const field of Object.keys(action.row_binding.map)) expect(action.fields.map((f) => f.name), `${action.id}.${field}`).toContain(field);
      }
    }
    expect(surface.sections.map((s) => s.id)).toEqual(["status", "subscriptions", "log", "assessments", "simulation", "quiet_bypass", "learning"]);
  });

  it("ingen feltnavn, fast kroppsfelt eller bekreftelsesnøkkel er et identitetsfelt (identitet kommer kun fra grantet), og hvert felt er en nøkkel ruten kjenner", () => {
    const forbidden = new Set<string>([...FORBIDDEN_IDENTITY_BODY_KEYS, "grant_token"]);
    for (const action of surface.actions) {
      const keys = ROUTES[action.endpoint]?.keys ?? [];
      // En handling hevder en idempotensnøkkel BARE når ruten selv tar imot den (ellers ville siden sendt et felt ruten avviser som `unknown_field`).
      expect(action.idempotency_key, action.id).toBe(keys.includes("idempotency_key"));
      for (const field of action.fields) {
        expect(forbidden.has(field.name), `${action.id}.${field.name}`).toBe(false);
        expect(keys, `${action.id}.${field.name}`).toContain(field.name);
      }
      for (const key of Object.keys(action.body)) expect(forbidden.has(key), `${action.id}.body.${key}`).toBe(false);
      for (const key of Object.values(action.typed_confirm ?? {})) {
        expect(forbidden.has(key), `${action.id}.typed.${key}`).toBe(false);
        expect(keys, `${action.id}.typed.${key}`).toContain(key);
      }
    }
  });

  it("rommene kommer fra domenet (kildenes rom), og et rom kan aldri være `personal` (ingen kilde bor der)", () => {
    expect(surface.spaces.map((s) => s.id)).toEqual(["home", "health", "business"]);
  });
});

describe("step-up: merkene i katalogen er det serveren håndhever (hver skriving gir 403 step_up_required uten signert økt)", () => {
  it("hver SKRIVING avvises FØR noe skrives for en usignert økt og for talekanalen; hver LESING slipper gjennom med begge", async () => {
    const res = await world.call(on.base, "/owner/surfaces", "owner-signed");
    for (const action of surfaceOf(res).actions) {
      const active = await world.call(on.base, action.endpoint, "owner-active");
      const voice = await world.call(on.base, action.endpoint, "owner-voice");
      if (action.step_up) {
        expect(action.mode, action.id).toBe("write");
        expect(active.status, action.id).toBe(403);
        expect(active.body, action.id).toMatchObject({ error: "step_up_required", reason: "step_up_required:signed_device_session" });
        expect(voice.status, action.id).toBe(403);
        expect(voice.body["reason"], action.id).toBe("step_up_required:channel_voice_not_allowed");
      } else {
        expect(action.mode, action.id).toBe("read");
        expect(active.body["error"], action.id).not.toBe("step_up_required");
        expect(voice.body["error"], action.id).not.toBe("step_up_required");
        // en lesing slipper forbi porten (200, eller 400 når en påkrevd felt mangler i den tomme kroppen), aldri 403
        expect([200, 400], `${action.id}: ${active.status}`).toContain(active.status);
        expect([200, 400], `${action.id}: ${voice.status}`).toContain(voice.status);
      }
    }
    expect(await world.db.registry.list(TENANT_A, "home")).toEqual([]);
    expect((await world.audit("situation.")).length).toBe(0);
  });

  it("rutene krever eier selv med signert økt: en annen person får 403 owner_required på hver handling (aldri step_up_required først)", async () => {
    const res = await world.call(on.base, "/owner/surfaces", "owner-signed");
    for (const action of surfaceOf(res).actions) {
      const other = await world.call(on.base, action.endpoint, "other-signed");
      expect(other.status, action.id).toBe(403);
      expect(other.body["error"], action.id).toBe("owner_required");
    }
  });
});

describe("redaksjon: katalogen bærer ingen identitet, hemmelighet eller grant", () => {
  it("ingen tenant-/person-id, grant, token-form eller intern sti i katalogsvaret", async () => {
    const res = await world.call(on.base, "/owner/surfaces", "owner-signed");
    for (const needle of [OWNER, TENANT_A, "owner-signed", "grant", "password", "secret", "Bearer ", "/home/", "node_modules", "postgres://"]) expect(res.text.includes(needle), needle).toBe(false);
    expect(res.text).not.toMatch(/sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\./);
  });
});
