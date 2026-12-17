import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChannelSessionAuthority, DeviceService, IdentityService, SessionGrantService, SessionService, subjectRef } from "@jarvis/core";
import { ownerStepUpDenial } from "@jarvis/tool-gateway";
import { FakeIdp } from "../../../packages/provider-adapters/test/support/fake-idp.ts";
import { P_MEMBER, P_OWNER, T_LOGIN, T_OWNER, startMc1aDb, type Mc1aDb } from "../../../modules/core/test/support/mc1a-db.ts";
import { ownerPredicate } from "../src/control-center/register.ts";
import { buildOidcWiring, type OidcWiring } from "../src/oidc-wiring.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";
import { generateDeviceKey, mintGrant } from "./support/grant-client.ts";

/**
 * WP-MC1a K7 (degradert modus) og «OIDC kan aldri gi step-up»: mot ekte Postgres, ekte enhetssignerte grants (`/devices/challenge` + `/session/authorize`), den ekte OIDC-adapteren og en fake IdP som slås av og på.
 * Det som bevises: (1) oppstart og eksisterende grants krever aldri IdP-en (grant-verifisering er lokal), (2) NYE enhetssignerte sesjoner kan utstedes mens IdP-en er nede, (3) OIDC-ruter feiler lukket med 503 + retry-after og
 * påvirker ikke andre ruter, (4) tilbake-normalt uten omstart, (5) en OIDC-innlogging utsteder ingen sesjon/grant og kan aldri tilfredsstille step-up.
 */
const REDIRECT = "http://127.0.0.1:3010/auth/oidc/callback";
const DEVICE = "mc1a-dev-owner";
const SUBJECT = "idp-sub-owner";
let db: Mc1aDb;
let idp: FakeIdp;
let base = "";
let wiring: Extract<OidcWiring, { state: "on" }>;
const closers: Array<() => Promise<void>> = [];
const key = generateDeviceKey();
const OWNER_SUBJECT = { device_id: DEVICE, person_id: P_OWNER, tenant_id: T_OWNER, memory_space: "business", channel: "api" } as const;

async function serve(deps: Partial<ApiDeps>): Promise<string> {
  const server = createApiServer(deps as ApiDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function env(over: Record<string, string> = {}): Record<string, string> {
  return { JARVIS_OIDC: "on", JARVIS_OIDC_ISSUER: idp.issuer, JARVIS_OIDC_CLIENT_ID: idp.clientId, JARVIS_OIDC_REDIRECT_URIS: REDIRECT, ...over };
}

const gate = ownerPredicate({ owner_person_id: P_OWNER, owner_tenants: [T_OWNER] });

function build(over: { now?: () => number; fetchImpl?: typeof fetch } = {}): Extract<OidcWiring, { state: "on" }> {
  const built = buildOidcWiring({
    env: env(), pool: db.app, defaultAuditTenantId: T_LOGIN, ownerGate: gate, secrets: { get: async () => undefined }, allowInsecureLoopback: true,
    ...(over.now !== undefined ? { now: over.now } : {}), ...(over.fetchImpl !== undefined ? { fetchImpl: over.fetchImpl } : {})
  });
  if (built.state !== "on") throw new Error(`wiring not on: ${JSON.stringify(built)}`);
  return built;
}

function apiDeps(oidc: Extract<OidcWiring, { state: "on" }>): Partial<ApiDeps> {
  const identity = new IdentityService(db.app);
  const sessions = new SessionService(db.app);
  const devices = new DeviceService(db.app);
  const grants = new SessionGrantService(db.app);
  return {
    identity, sessions, devices, grants,
    channelAuthority: new ChannelSessionAuthority({ pool: db.app, devices, sessions, identity, grants }),
    ownerGate: gate,
    rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 },
    // WP-SECFIX4: `link` kalles gjennom nødbremsen (fail closed uten kobling); bryteren er AV her, så ruten oppfører seg som før.
    emergencyBrake: { killSwitch: { isActiveDurable: async () => false } },
    oidc: oidc.api
  };
}

beforeAll(async () => {
  db = await startMc1aDb("mc1a-degraded");
  await db.admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-mc1a-owner', $1, 'business')", [T_OWNER]);
  await db.admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'api', $4)", [DEVICE, T_OWNER, P_OWNER, key.publicKeyPem]);
  idp = new FakeIdp({ redirectUris: [REDIRECT] });
  await idp.start();
  idp.user = { sub: SUBJECT, acr: "phr", amr: ["hwk"] };
  wiring = build();
  base = await serve(apiDeps(wiring));
}, 300_000);

afterAll(async () => {
  for (const close of closers) await close();
  await idp?.stop();
  await db?.stop();
}, 120_000);

const post = async (path: string, body: unknown, origin = base): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> => {
  const res = await fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {}, headers: res.headers };
};
const get = async (path: string, origin = base): Promise<{ status: number; text: string; headers: Headers }> => {
  const res = await fetch(`${origin}${path}`, { redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
};
const count = async (table: string): Promise<number> => ((await db.admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0] as { n: number }).n;
const listLinks = (grant: string, origin = base) => post("/owner/identity-links", { grant_token: grant, action: "list", target_person: P_OWNER }, origin);

describe("K7: oppstart og eksisterende grants er uavhengige av IdP-en", () => {
  it("wiring og server er oppe uten ETT ENESTE kall til IdP-en (discovery/JWKS hentes ved første bruk)", () => {
    expect(wiring.state).toBe("on");
    expect(idp.requests).toHaveLength(0);
  });

  it("en ekte, enhetssignert grant (signed, kanal api) virker mot den grant-beskyttede koblingsruten uten at IdP-en kontaktes", async () => {
    const grant = await mintGrant(base, OWNER_SUBJECT, key);
    const res = await listLinks(grant);
    expect(res.status).toBe(200);
    expect(res.body["ok"]).toBe(true);
    expect(idp.requests).toHaveLength(0);
  });

  it("eksisterende grant virker FORTSATT mens IdP-en er nede (verifisering er lokal: grant-rad + enhetsnøkkel + medlemskap), gjentatte ganger", async () => {
    const grant = await mintGrant(base, OWNER_SUBJECT, key);
    await idp.stop();
    try {
      for (let i = 0; i < 5; i += 1) expect((await listLinks(grant)).status, `kall ${i}`).toBe(200);
      // også en NY enhetssignert sesjon kan utstedes mens IdP-en er nede: veien går via enhetsnøkkelen, aldri IdP
      const fresh = await mintGrant(base, OWNER_SUBJECT, key);
      expect((await listLinks(fresh)).status).toBe(200);
    } finally {
      await idp.start();
    }
  });

  it("ruter som ikke er OIDC er upåvirket av at OIDC-rutene feiler: 503 på /auth/oidc/start (fersk adapter, ingen discovery-cache) endrer ingenting for grant-ruter, og feilen er revidert uten detaljer", async () => {
    // A-LOW-3: et negativt utfall caches nå i høyst 30 s (klokken injiseres, så testen ikke venter): innenfor intervallet gir et nytt innloggingsforsøk fortsatt 503 UTEN utgående forespørsel, deretter er det normalt igjen uten omstart
    let skewMs = 0;
    let outbound = 0;
    const counting = ((...args: Parameters<typeof fetch>) => { outbound += 1; return fetch(...args); }) as typeof fetch;
    const fresh = build({ now: () => Date.now() + skewMs, fetchImpl: counting }); // ingen discovery-cache: første bruk MÅ nå IdP-en
    const origin = await serve(apiDeps(fresh));
    const grant = await mintGrant(origin, OWNER_SUBJECT, key);
    await idp.stop();
    try {
      const before = (await db.admin.query("SELECT COALESCE(max(audit_id), 0)::int AS m FROM audit_events")).rows[0].m as number;
      const attempts = await count("oidc_login_attempts");
      for (let i = 0; i < 3; i += 1) {
        const start = await get("/auth/oidc/start", origin);
        expect(start.status, `start ${i}`).toBe(503);
        expect(JSON.parse(start.text)).toMatchObject({ error: "idp_unavailable" });
        expect(start.headers.get("retry-after")).toBe("30");
        expect(start.headers.get("set-cookie")).toBeNull();
        expect(start.headers.get("location")).toBeNull();
        expect((await listLinks(grant, origin)).status, `grant-rute etter start ${i}`).toBe(200);
      }
      expect(await count("oidc_login_attempts")).toBe(attempts);
      const audits = (await db.admin.query("SELECT type, decision, reason, tenant_id, payload FROM audit_events WHERE audit_id > $1 AND type = 'oidc_login_failed' ORDER BY audit_id", [before])).rows;
      expect(audits).toHaveLength(3);
      for (const row of audits) {
        expect(row).toMatchObject({ decision: "DENY", tenant_id: T_LOGIN });
        expect(["idp_unavailable", "idp_timeout"]).toContain(row.reason);
        expect(row.payload).toMatchObject({ stage: "start", category: "idp_unavailable" });
      }
      // de tre mislykkede startene gav høyst ÉN utgående forespørsel (discovery); de to siste ble dempet uten å nå nettverket
      expect(outbound).toBe(1);
    } finally {
      await idp.start();
    }
    // IdP-en er tilbake, men det negative utfallet gjelder i 30 s: fortsatt 503 og fortsatt ingen ny utgående forespørsel
    const throttled = await get("/auth/oidc/start", origin);
    expect(throttled.status).toBe(503);
    expect(outbound).toBe(1);
    // tilbake til normalt UTEN omstart når intervallet har gått
    skewMs += 31_000;
    const recovered = await get("/auth/oidc/start", origin);
    expect(recovered.status).toBe(302);
    expect(recovered.headers.get("location")).toContain(`${idp.issuer}/authorize?`);
    expect(outbound).toBeGreaterThan(1);
  });

  it("A-LOW-3 / B-L2 (rutenivå): 20 uautentiserte GET /auth/oidc/start mot en DØD IdP gir høyst ÉN utgående forespørsel, alle 503 med retry-after 30, ingen cookie og ingen forsøksrader", async () => {
    let outbound = 0;
    const counting = ((...args: Parameters<typeof fetch>) => { outbound += 1; return fetch(...args); }) as typeof fetch;
    const origin = await serve(apiDeps(build({ fetchImpl: counting })));
    const attempts = await count("oidc_login_attempts");
    await idp.stop();
    try {
      for (let i = 0; i < 20; i += 1) {
        const res = await get("/auth/oidc/start", origin);
        expect(res.status, `start ${i}`).toBe(503);
        expect(res.headers.get("retry-after")).toBe("30");
        expect(res.headers.get("set-cookie")).toBeNull();
      }
      expect(outbound).toBe(1);
      expect(await count("oidc_login_attempts")).toBe(attempts);
    } finally {
      await idp.start();
    }
  });
});

describe("B-M1 (lead-avgjørelse: PARTIAL, IKKE blokkert på IdP-helse): koblingsruten har ingen IdP-avhengighet - atferden er pinnet", () => {
  /** Hele eierflyten mot koblingsruten: preview -> link (ny) -> list -> revoke -> link (reaktivering) -> link igjen (uendret). Frasen hentes fra preview, slik eierens klient gjør. */
  async function linkFlow(origin: string, grant: string, subject: string): Promise<Record<string, unknown>> {
    const body = (action: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ grant_token: grant, action, target_person: P_MEMBER, subject, ...extra });
    const preview = await post("/owner/identity-links", body("preview"), origin);
    expect(preview.status, "preview").toBe(200);
    const phrase = (preview.body["data"] as { confirm_phrase: string }).confirm_phrase;
    const created = await post("/owner/identity-links", body("link", { confirm: phrase }), origin);
    expect(created.status, "link (ny)").toBe(200);
    expect(created.body["data"]).toMatchObject({ outcome: "created", status: "active", target_person: P_MEMBER });
    const linkId = (created.body["data"] as { link_id: string }).link_id;
    const listed = await post("/owner/identity-links", { grant_token: grant, action: "list", target_person: P_MEMBER }, origin);
    expect(listed.status, "list").toBe(200);
    expect((listed.body["data"] as { links: Array<{ link_id: string; status: string }> }).links.find((l) => l.link_id === linkId)).toMatchObject({ status: "active" });
    const revoked = await post("/owner/identity-links", { grant_token: grant, action: "revoke", link_id: linkId, reason: "b-m1-test", confirm: `REVOKE ${linkId}` }, origin);
    expect(revoked.status, "revoke").toBe(200);
    expect(revoked.body["data"]).toMatchObject({ link_id: linkId, status: "revoked" });
    const reactivated = await post("/owner/identity-links", body("link", { confirm: phrase }), origin);
    expect(reactivated.status, "link (reaktivering)").toBe(200);
    expect(reactivated.body["data"]).toMatchObject({ outcome: "reactivated", status: "active" });
    const again = await post("/owner/identity-links", body("link", { confirm: phrase }), origin);
    expect(again.body["data"]).toMatchObject({ outcome: "unchanged", status: "active" });
    return { linkId };
  }

  it("MED IdP-en oppe gjør hele koblingsflyten (preview, link, list, revoke, reaktivering) INGEN forespørsel til IdP-en: koblingen har ingen IdP-avhengighet", async () => {
    const origin = await serve(apiDeps(build()));
    const grant = await mintGrant(origin, OWNER_SUBJECT, key);
    const before = idp.requests.length;
    await linkFlow(origin, grant, "idp-sub-b-m1-up");
    expect(idp.requests.length).toBe(before);
  });

  it("MED IdP-en nede virker preview, link (ny, reaktivering, uendret), list og revoke (200) - mens /auth/oidc/start gir 503 idp_unavailable og INGEN sesjon utstedes (ingen nye koblinger BLOKKERES av IdP-brudd: PARTIAL, dokumentert i runbook §7)", async () => {
    const fresh = build(); // ingen discovery-cache: innloggingsstart MÅ nå IdP-en og feiler lukket
    const origin = await serve(apiDeps(fresh));
    const grant = await mintGrant(origin, OWNER_SUBJECT, key);
    const sessionsBefore = await count("sessions");
    const grantsBefore = await count("session_grants");
    const auditMark = (await db.admin.query("SELECT COALESCE(max(audit_id), 0)::int AS m FROM audit_events")).rows[0].m as number;
    await idp.stop();
    try {
      await linkFlow(origin, grant, "idp-sub-b-m1-down");
      const start = await get("/auth/oidc/start", origin);
      expect(start.status).toBe(503);
      expect(JSON.parse(start.text)).toMatchObject({ error: "idp_unavailable" });
      expect(start.headers.get("retry-after")).toBe("30");
      // koblingene som ble opprettet under avbruddet er virkningsløse så lenge IdP-en er nede, og de utsteder aldri en sesjon (MC3)
      expect(await count("sessions")).toBe(sessionsBefore);
      expect(await count("session_grants")).toBe(grantsBefore);
    } finally {
      await idp.start();
    }
    const audit = (await db.admin.query("SELECT type, decision FROM audit_events WHERE audit_id > $1 AND type LIKE 'idp_link_%' ORDER BY audit_id", [auditMark])).rows as Array<{ type: string; decision: string }>;
    expect(audit.map((r) => r.type)).toEqual(["idp_link_created", "idp_link_revoked", "idp_link_reactivated", "idp_link_unchanged"]);
    expect(audit.every((r) => r.decision === "ALLOW")).toBe(true);
  });

  it("runbooken sier det ærlig (PARTIAL, med begrunnelsen) i §7 og §11, og testen over er det som låser atferden", () => {
    const rb = readFileSync(fileURLToPath(new URL("../../../docs/runbooks/WPMC1A_OIDC_ADAPTER.md", import.meta.url)), "utf8");
    const sec7 = rb.slice(rb.indexOf("## 7. "), rb.indexOf("## 8. "));
    const sec11 = rb.slice(rb.indexOf("## 11. "), rb.indexOf("## 12. "));
    for (const sec of [sec7, sec11]) {
      expect(sec).toContain("`PARTIAL`");
      expect(sec).toContain("ingen nye koblinger ved IdP-brudd");
      expect(sec).toContain("`wpmc1a-oidc-degraded.test.ts`");
    }
    expect(sec7).toContain("preview");
    expect(sec7).toContain("revoke");
  });
});

describe("OIDC kan aldri gi en sesjon eller satisfy step-up", () => {
  async function oidcLogin(): Promise<{ status: number; text: string; headers: Headers }> {
    const start = await get("/auth/oidc/start");
    expect(start.status).toBe(302);
    const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const browsed = await idp.browse(start.headers.get("location") ?? "");
    const search = browsed.location ? new URL(browsed.location).search : "";
    const res = await fetch(`${base}/auth/oidc/callback${search}`, { redirect: "manual", headers: { cookie } });
    return { status: res.status, text: await res.text(), headers: res.headers };
  }

  it("etter en vellykket OIDC-innlogging (koblet via den ekte, signerte eier-veien) er svaret nøytralt og INGEN sesjon, grant, enhet eller godkjenning er opprettet", async () => {
    const grant = await mintGrant(base, OWNER_SUBJECT, key);
    const linked = await post("/owner/identity-links", { grant_token: grant, action: "link", target_person: P_OWNER, subject: SUBJECT, confirm: `LINK ${P_OWNER} ${subjectRef(idp.issuer, SUBJECT)}` });
    expect(linked.status).toBe(200);
    expect(linked.body["data"]).toMatchObject({ outcome: "created", status: "active" });
    const tables = ["sessions", "session_grants", "devices", "approvals", "device_enrollment_tickets", "revoked_device_keys"];
    const before = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await count(t)])));
    const result = await oidcLogin();
    expect(result.status).toBe(200);
    expect(JSON.parse(result.text)).toMatchObject({ ok: true, status: "verified", session: "not_issued" });
    expect(result.headers.get("set-cookie")).toContain("Max-Age=0");
    const after = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await count(t)])));
    expect(after).toEqual(before);
    const verified = (await db.admin.query("SELECT person_id, tenant_id, decision FROM audit_events WHERE type = 'oidc_login_verified'")).rows;
    expect(verified).toEqual([{ person_id: P_OWNER, tenant_id: T_OWNER, decision: "ALLOW" }]);
  });

  it("det finnes ingen vei fra OIDC til en grant: /session/authorize krever enhetsbevis (signert utfordring) og ignorerer/avviser OIDC-bevis", async () => {
    const base0 = { channel: "web", person_id: P_OWNER, tenant_id: T_OWNER, device_id: DEVICE, memory_space: "business" };
    for (const extra of [{}, { id_token: "x.y.z" }, { code: "abc", state: "s" }, { oidc: { subject: SUBJECT } }, { auth_strength: "signed" }, { verified_login: { sealed: true } }]) {
      const res = await post("/session/authorize", { ...base0, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(403);
      expect(res.body["ok"]).not.toBe(true);
      expect(res.body["grant"]).toBeUndefined();
    }
  });

  it("styrken fra en IdP er aldri `signed`: step-up avviser enhver `active`/`passive`-økt (og IdP-kanalen), kun device-signert økt fra en eier-kanal slipper gjennom", () => {
    for (const strength of ["active", "passive"] as const) {
      for (const channel of ["web", "api", "desktop", "mobile"] as const) expect(ownerStepUpDenial({ auth_strength: strength, channel }), `${strength}/${channel}`).toBe("step_up_required:signed_device_session");
    }
    expect(ownerStepUpDenial({ auth_strength: "signed", channel: "api" })).toBeUndefined();
  });

  it("koblingsruten kan ikke nås uten en ekte enhetssignert grant: OIDC-innlogging gir ingen token som kan sendes som grant_token", async () => {
    const result = await oidcLogin();
    expect(result.status).toBeGreaterThanOrEqual(200);
    const text = result.text + [...result.headers.entries()].map(([k, v]) => `${k}:${v}`).join("\n");
    expect(text).not.toMatch(/grant|token|bearer|jwt|eyJ/i);
    // en oppdiktet «grant» (f.eks. fra en id_token eller en cookie) avvises av grant-verifiseringen
    for (const forged of ["eyJhbGciOiJub25lIn0.e30.", "oidc-session", SUBJECT, "Bearer x"]) {
      const res = await post("/owner/identity-links", { grant_token: forged, action: "list", target_person: P_OWNER });
      expect(res.status, forged).toBe(403);
      expect(res.body).toMatchObject({ error: "identity_denied" });
    }
  });

  it("medlemmer uten eier-rolle kan ikke bruke koblingsruten selv med en ekte signert grant (eier-porten er deterministisk)", async () => {
    const memberKey = generateDeviceKey();
    await db.admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ('mc1a-dev-member', $1, $2, 'api', $3)", [T_OWNER, P_MEMBER, memberKey.publicKeyPem]);
    const grant = await mintGrant(base, { device_id: "mc1a-dev-member", person_id: P_MEMBER, tenant_id: T_OWNER, memory_space: "business", channel: "api" }, memberKey);
    const res = await post("/owner/identity-links", { grant_token: grant, action: "list", target_person: P_OWNER });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "owner_required" });
  });
});
