import type { AddressInfo } from "node:net";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { subjectRef } from "@jarvis/core";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX4 fiksrunde 1 (F1b): to ruter er MULTIPLEKSET (én sti, flere handlinger) og står i klassen `config`, men den ene handlingen som UTVIDER tilgang eller oppretter noe nytt (`link` på `/owner/identity-links`, `provision` på
 * `/owner/business-tenants`) kalles gjennom bremsen i håndtereren og avvises som en effekt-rute: 503 `effect_blocked` FØR noe skrives. De øvrige handlingene (forhåndsvisning, tilbakekall, liste) virker og bærer markøren. Rekkefølgen er
 * bevisst: autentisering -> eier -> trinn-opp -> bremse -> bekreftelse -> skriving, så en `active`-sesjon får samme 403 `step_up_required` med bremsen PÅ og AV. Den EKTE `createApiServer` med falske tjenester som teller kall (ingen database);
 * identiteter og verdier er syntetiske.
 */
type Mode = "on" | "off" | "throws";
const state: { mode: Mode; reads: number } = { mode: "off", reads: 0 };
const counters = { createLink: 0, revokeLink: 0, listLinks: 0, poolTouched: 0 };
const resetCounters = (): void => { for (const k of Object.keys(counters) as Array<keyof typeof counters>) counters[k] = 0; state.reads = 0; };

const ISSUER = "https://idp.invalid";
const OWNER = { person_id: "p-owner", tenant_id: "t-owner" };
const GRANTS: Record<string, Record<string, string>> = {
  owner: { ...OWNER, channel: "web", auth_strength: "signed", session_id: "s-1", memory_space: "business", device_id: "web-owner" },
  "owner-active": { ...OWNER, channel: "web", auth_strength: "active", session_id: "s-2", memory_space: "business", device_id: "web-owner-2" },
  other: { person_id: "p-other", tenant_id: "t-owner", channel: "web", auth_strength: "signed", session_id: "s-3", memory_space: "business", device_id: "web-other" }
};

const links = {
  createLink: async () => { counters.createLink += 1; return { ok: true, outcome: "created", link: { link_id: "lnk-fixed", person_id: "p-owner", status: "active" } }; },
  revokeLink: async () => { counters.revokeLink += 1; return { ok: true, link: { link_id: "lnk-fixed", status: "revoked" } }; },
  listForPerson: async () => { counters.listLinks += 1; return { ok: true, links: [] }; },
  auditMalformedRequest: async () => undefined
};
/** En pool som kun teller at noen prøver å bruke den: `provision` når aldri hit med bremsen på. */
const fakePool = { connect: async () => { counters.poolTouched += 1; throw new Error("pool_touched"); } } as unknown as pg.Pool;

function depsWith(brake: "wired" | "absent"): ApiDeps {
  const reader = { isActiveDurable: async (): Promise<boolean> => { state.reads += 1; if (state.mode === "throws") throw new Error("durable_store_down"); return state.mode === "on"; } };
  return {
    grants: { verify: async (token: string) => (GRANTS[token] !== undefined ? { ok: true, grant: GRANTS[token] } : { ok: false, reason: "grant_invalid" }) },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    owner: { tenant_id: OWNER.tenant_id, person_id: OWNER.person_id },
    ownerGate: (identity: { person_id: string; tenant_id: string; delegation_id?: string }) => identity.person_id === OWNER.person_id && identity.tenant_id === OWNER.tenant_id && identity.delegation_id === undefined,
    rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 },
    oidc: { login: {}, redirectUris: ["http://127.0.0.1:3010/auth/oidc/callback"], cookie: { name: "jarvis_oidc", path: "/", secure: false }, issuer: ISSUER, links },
    businessTenants: { pool: fakePool },
    ...(brake === "wired" ? { emergencyBrake: { killSwitch: reader } } : {})
  } as unknown as ApiDeps;
}

const closers: Array<() => Promise<void>> = [];
async function listen(deps: ApiDeps): Promise<string> {
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
let wired = "";
let absent = "";
beforeAll(async () => {
  wired = await listen(depsWith("wired"));
  absent = await listen(depsWith("absent"));
});
afterAll(async () => { for (const c of closers) await c(); });
beforeEach(() => { resetCounters(); state.mode = "off"; });

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- testens svar-JSON er bevisst løst typet
type Json = any;
async function post(base: string, path: string, token: string | null, body: Record<string, unknown>): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(token !== null ? { grant_token: token } : {}), ...body }) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}
const LINKS = "/owner/identity-links";
const TENANTS = "/owner/business-tenants";
const linkBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ action: "link", target_person: "p-owner", subject: "sub-synthetic-1", confirm: `LINK p-owner ${subjectRef(ISSUER, "sub-synthetic-1")}`, ...over });
const previewBody = { action: "preview", target_person: "p-owner", subject: "sub-synthetic-1" };
const revokeBody = { action: "revoke", link_id: "lnk-fixed", reason: "test", confirm: "REVOKE lnk-fixed" };
const listBody = { action: "list", target_person: "p-owner" };
const tenantBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ action: "provision", name: "Testfirma", confirm: true, confirm_tenant_id: "tenant-testfirma", ...over });

describe("SECFIX4 F1b: /owner/identity-links - kun `link` er en effekt-handling", () => {
  it("bremsen AV: alle fire handlinger virker som før (link når tjenesten, ingen kill_switch-nøkkel)", async () => {
    const link = await post(wired, LINKS, "owner", linkBody());
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    expect(link.body).toEqual({ ok: true, data: { link_id: "lnk-fixed", outcome: "created", status: "active", target_person: "p-owner" } });
    expect((await post(wired, LINKS, "owner", previewBody)).status).toBe(200);
    expect((await post(wired, LINKS, "owner", revokeBody)).status).toBe(200);
    expect((await post(wired, LINKS, "owner", listBody)).status).toBe(200);
    expect(counters).toMatchObject({ createLink: 1, revokeLink: 1, listLinks: 1 });
  });

  it("bremsen PÅ: link avvises med 503 effect_blocked (kun error/reason/request_id) FØR tjenesten røres, med EN lesing av bremsen per forespørsel", async () => {
    state.mode = "on";
    const res = await post(wired, LINKS, "owner", linkBody());
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(Object.keys(res.body).sort()).toEqual(["error", "reason", "request_id"]);
    expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
    expect(counters.createLink).toBe(0);
    expect(state.reads).toBe(1);
  });

  it("bremsen PÅ: avslaget kommer før bekreftelsen (uten confirm er det fortsatt 503, ikke 400), og ugyldige tegn/felter rører heller ingenting", async () => {
    state.mode = "on";
    const noConfirm = await post(wired, LINKS, "owner", linkBody({ confirm: undefined }));
    expect(noConfirm.status).toBe(503);
    expect(counters.createLink).toBe(0);
  });

  it("bremsen PÅ: forhåndsvisning, tilbakekall og liste virker (200) og bærer kill_switch: active til eieren", async () => {
    state.mode = "on";
    for (const [name, body] of [["preview", previewBody], ["revoke", revokeBody], ["list", listBody]] as const) {
      const res = await post(wired, LINKS, "owner", body);
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(200);
      expect(res.body.kill_switch, name).toBe("active");
    }
    expect(counters).toMatchObject({ createLink: 0, revokeLink: 1, listLinks: 1 });
  });

  it("bremsen kan ikke leses: link 503 kill_switch_unreadable; forhåndsvisning virker med kill_switch: unreadable", async () => {
    state.mode = "throws";
    const blocked = await post(wired, LINKS, "owner", linkBody());
    expect(blocked.status).toBe(503);
    expect(blocked.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    const preview = await post(wired, LINKS, "owner", previewBody);
    expect(preview.status).toBe(200);
    expect(preview.body.kill_switch).toBe("unreadable");
    expect(counters.createLink).toBe(0);
  });

  it("bremsekoblingen mangler (feilkobling): link avvises (fail closed) mens forhåndsvisning virker UTEN markør (svaret er byte-likt som før)", async () => {
    const blocked = await post(absent, LINKS, "owner", linkBody());
    expect(blocked.status).toBe(503);
    expect(blocked.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    expect(counters.createLink).toBe(0);
    const preview = await post(absent, LINKS, "owner", previewBody);
    expect(preview.status).toBe(200);
    expect(Object.keys(preview.body)).not.toContain("kill_switch");
  });

  it("rekkefølgen: `active`-sesjon gir 403 step_up_required med bremsen PÅ og AV; en annen person gir owner-avslag; uten grant 401 og ugyldig grant 403", async () => {
    for (const mode of ["on", "off"] as const) {
      state.mode = mode;
      const res = await post(wired, LINKS, "owner-active", linkBody());
      expect(res.status, mode).toBe(403);
      expect(res.body.error, mode).toBe("step_up_required");
    }
    state.mode = "on";
    const other = await post(wired, LINKS, "other", linkBody());
    expect(other.status).toBe(403);
    expect(other.body.error).not.toBe("effect_blocked");
    expect((await post(wired, LINKS, null, linkBody())).status).toBe(401);
    expect((await post(wired, LINKS, "bogus", linkBody())).status).toBe(403);
    expect(counters.createLink).toBe(0);
  });
});

describe("SECFIX4 F1b: /owner/business-tenants - kun `provision` er en effekt-handling", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterAll(() => { errSpy?.mockRestore(); });

  it("bremsen AV: provision går videre til opprettelsen (databasen forsøkes brukt); forhåndsvisning svarer uten markør", async () => {
    const preview = await post(wired, TENANTS, "owner", { action: "preview", name: "Testfirma" });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.data.confirm_tenant_id_required).toBe("tenant-testfirma");
    expect(Object.keys(preview.body)).not.toContain("kill_switch");
    await post(wired, TENANTS, "owner", tenantBody());
    expect(counters.poolTouched).toBeGreaterThanOrEqual(1);
  });

  it("bremsen PÅ: provision avvises med 503 effect_blocked (kun error/reason/request_id) FØR databasen røres, selv uten bekreftelse; en lesing per forespørsel", async () => {
    state.mode = "on";
    const res = await post(wired, TENANTS, "owner", tenantBody());
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(Object.keys(res.body).sort()).toEqual(["error", "reason", "request_id"]);
    expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
    expect(counters.poolTouched).toBe(0);
    expect(state.reads).toBe(1);
    resetCounters();
    state.mode = "on";
    expect((await post(wired, TENANTS, "owner", { action: "provision", name: "Testfirma" })).status).toBe(503);
    expect(counters.poolTouched).toBe(0);
  });

  it("bremsen PÅ: forhåndsvisning virker (200) og bærer kill_switch: active; ulesbar gir unreadable", async () => {
    state.mode = "on";
    const on = await post(wired, TENANTS, "owner", { action: "preview", name: "Testfirma" });
    expect(on.status).toBe(200);
    expect(on.body.kill_switch).toBe("active");
    state.mode = "throws";
    const broken = await post(wired, TENANTS, "owner", { action: "preview", name: "Testfirma" });
    expect(broken.status).toBe(200);
    expect(broken.body.kill_switch).toBe("unreadable");
    const blocked = await post(wired, TENANTS, "owner", tenantBody());
    expect(blocked.status).toBe(503);
    expect(blocked.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    expect(counters.poolTouched).toBe(0);
  });

  it("bremsekoblingen mangler: provision avvises (fail closed), forhåndsvisning virker uten markør", async () => {
    const blocked = await post(absent, TENANTS, "owner", tenantBody());
    expect(blocked.status).toBe(503);
    expect(blocked.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    expect(counters.poolTouched).toBe(0);
    const preview = await post(absent, TENANTS, "owner", { action: "preview", name: "Testfirma" });
    expect(preview.status).toBe(200);
    expect(Object.keys(preview.body)).not.toContain("kill_switch");
  });

  it("rekkefølgen: `active`-sesjon gir 403 step_up_required med bremsen PÅ og AV; en annen person gir 403 owner_only; ugyldig handling gir 400 før bremsen", async () => {
    for (const mode of ["on", "off"] as const) {
      state.mode = mode;
      const res = await post(wired, TENANTS, "owner-active", tenantBody());
      expect(res.status, mode).toBe(403);
      expect(res.body.error, mode).toBe("step_up_required");
    }
    state.mode = "on";
    const other = await post(wired, TENANTS, "other", tenantBody());
    expect(other.status).toBe(403);
    expect(other.body.error).toBe("owner_only");
    expect((await post(wired, TENANTS, "owner", tenantBody({ action: "bogus" }))).status).toBe(400);
    expect(counters.poolTouched).toBe(0);
  });
});

/**
 * Fiksrunde 2 (F6): eierens EGNE feilsvar på en `config`-rute bærer markøren mens bremsen er på (bevisst avveining, runbook §7): markøren er et hint til eierens flate, ikke en feilkode, og legges på alle objektsvar fra ruten, også et 403. Et svar til en
 * annen enn eieren får den aldri, og med bremsen AV er svaret uten den. Ingen database og ingen bivirkning: sesjonen uten steg-opp stanses før noe skrives.
 */
describe("SECFIX4 fiks2 F6: eierens egne feilsvar på en config-rute bærer markøren", () => {
  const CASES = [[LINKS, linkBody()], [TENANTS, tenantBody()]] as const;

  it("bremsen PÅ eller ulesbar: 403 step_up_required fra eierens `active`-sesjon har kill_switch (active/unreadable), og feilkoden er den samme som uten markør", async () => {
    for (const [path, body] of CASES) {
      for (const [mode, marker] of [["on", "active"], ["throws", "unreadable"]] as const) {
        state.mode = mode;
        const res = await post(wired, path, "owner-active", body);
        expect(res.status, `${path} ${mode}`).toBe(403);
        expect(res.body, `${path} ${mode}`).toMatchObject({ error: "step_up_required", kill_switch: marker });
      }
    }
    expect(counters).toMatchObject({ createLink: 0, poolTouched: 0 });
  });

  it("bremsen AV: samme 403 uten kill_switch (svaret er byte-likt som før); en annen enn eieren får aldri kill_switch, heller ikke med bremsen på", async () => {
    for (const [path, body] of CASES) {
      state.mode = "off";
      const off = await post(wired, path, "owner-active", body);
      expect(off.status, path).toBe(403);
      expect(Object.keys(off.body), `${path}: bremsen AV`).not.toContain("kill_switch");
      for (const mode of ["on", "throws"] as const) {
        state.mode = mode;
        const other = await post(wired, path, "other", body);
        expect(other.status, `${path} ${mode}`).toBe(403);
        expect(Object.keys(other.body), `${path} ${mode}: en annen enn eieren`).not.toContain("kill_switch");
      }
    }
    expect(counters).toMatchObject({ createLink: 0, poolTouched: 0 });
  });
});
