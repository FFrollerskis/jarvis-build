import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations, type OrgCredentialOutcome, type OrgCredentialRequest, type OrgCredentialResolver } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  AccessTokenCache, DropboxTransport, MicrosoftGraphAuth, MicrosoftOutlookTransport, OneDriveTransport, SpotifyTransport, ToolGateway, bearerFor,
  type ToolDefinition, type ToolInvocationContext, type ToolTransport
} from "@jarvis/tool-gateway";

/**
 * WP-SECFIX3 (L4, F-3): en verdi fra per-org-hvelvet skal ALDRI kombineres med en global fornyelsesbane.
 *  A. gatewayen sender en kilde-markor (`org` | `legacy`) med credentialen, KUN naar `orgSecrets` er konfigurert (uten er konteksten identisk med main).
 *  B. Dropbox, OneDrive/Outlook og Spotify bruker org-verdien som den er: ingen utveksling mot den globale refresh-konfigen, ingen global tilbakeskriving.
 *  C. en rotasjon fra en org-ref persisteres aldri (kode + logg); eldre (legacy) oppfoersel er uendret.
 *  D. paritet: uten en org-verdi (flagg AV, observe, uregistrert ref) er alt som for.
 * Verdiene bygges ved kjoering (aldri leverandor-formede noekler).
 */
const OWNER = "person-secfix3-org-owner";
const T = "tenant-secfix3-org";
const SUFFIX = Date.now().toString(36);
const ORG_VALUE = `orgvalue-${SUFFIX}-aaaa`;
const LEGACY_STATIC = `legacystatic-${SUFFIX}-bbbb`;
const GLOBAL_REFRESH = `globalrefresh-${SUFFIX}-cccc`;
const GLOBAL_ACCESS = `globalaccess-${SUFFIX}-dddd`;
const ROTATED = `rotated-${SUFFIX}-eeee`;
const identity = (): IdentityContext => ({ person_id: OWNER, tenant_id: T, memory_space_id: "business", session_id: "sess-secfix3", device_id: "dev-pc", channel: "api", auth_strength: "active" });

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix3-org-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix3_org LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_secfix3_org");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [T]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, T]);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_secfix3_org", password: "pw2" });
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T] } });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

class ContextTransport implements ToolTransport {
  readonly contexts: ToolInvocationContext[] = [];
  readonly credentials: string[] = [];
  invoke(_action: string, _parameters: Record<string, JsonValue>, credential: string, context: ToolInvocationContext): Promise<{ data: JsonValue }> {
    this.contexts.push(context);
    this.credentials.push(credential);
    return Promise.resolve({ data: { ok: true } });
  }
}

function def(over: Partial<ToolDefinition> & { transport: ToolTransport; tool_id: string; action: string; credential_ref: string }): ToolDefinition {
  return {
    description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"], capability_class: "A", scopes: [], reversible: true, rollback_procedure: "manuell rutine",
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, output_trust: "internal", ...over
  } as ToolDefinition;
}

class SpyResolver implements OrgCredentialResolver {
  readonly requests: OrgCredentialRequest[] = [];
  constructor(readonly mode: "observe" | "enforce", private readonly outcome: OrgCredentialOutcome) {}
  resolve(request: OrgCredentialRequest): Promise<OrgCredentialOutcome> {
    this.requests.push(request);
    return Promise.resolve(this.outcome);
  }
}
const ORG: OrgCredentialOutcome = { kind: "value", value: ORG_VALUE };
const LEGACY: OrgCredentialOutcome = { kind: "legacy" };

function gatewayWith(options: ConstructorParameters<typeof ToolGateway>[5], provider: Record<string, string>, defs: ToolDefinition[]): ToolGateway {
  const secrets = { name: "spy", get: async (ref: string) => provider[ref] ?? null };
  const gw = new ToolGateway(app, policy, secrets, undefined, undefined, options);
  for (const d of defs) gw.register(d);
  return gw;
}
const run = (gw: ToolGateway, tool_id: string, action: string, parameters: Record<string, JsonValue> = {}) =>
  gw.execute({ identity: identity(), tool_id, action, parameters } as Parameters<ToolGateway["execute"]>[0]);

// ---------- fetch-spy ----------
interface Seen { url: string; method: string; auth: string | undefined; body: string }
let seen: Seen[] = [];
let errors: string[] = [];

function respond(url: string): Response {
  const json = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (url === "https://api.dropboxapi.com/oauth2/token") return json({ access_token: GLOBAL_ACCESS, expires_in: 14_400 });
  if (url === "https://api.dropboxapi.com/2/files/list_folder") return json({ entries: [] });
  if (url === "https://api.dropboxapi.com/2/files/create_folder_v2") return json({ metadata: { name: "ny" } });
  if (url === "https://content.dropboxapi.com/2/files/upload") return json({ id: "id:1", path_display: "/a.txt", size: 3 });
  if (url === "https://content.dropboxapi.com/2/files/download") return new Response("hei", { status: 200, headers: { "Dropbox-API-Result": JSON.stringify({ name: "a.txt", size: 3 }) } });
  if (url.startsWith("https://login.microsoftonline.com/")) return json({ access_token: GLOBAL_ACCESS, expires_in: 3600, refresh_token: ROTATED });
  if (url.startsWith("https://graph.microsoft.com/v1.0/")) return json({ value: [] });
  if (url === "https://accounts.spotify.com/api/token") return json({ access_token: GLOBAL_ACCESS, expires_in: 3600, refresh_token: ROTATED });
  if (url === "https://api.spotify.com/v1/me/player/currently-playing") return new Response(null, { status: 204 });
  return json({ error: "unexpected_url" }, 500);
}

beforeEach(() => {
  seen = [];
  errors = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, method: init?.method ?? "GET", auth: headers["authorization"] ?? headers["Authorization"], body: init?.body === undefined || init.body === null ? "" : typeof init.body === "string" ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : "<binary>" });
    return respond(url);
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const exchanges = (host: string): Seen[] => seen.filter((s) => s.url.startsWith(host) && s.method === "POST" && /grant_type=refresh_token/.test(s.body));
const bearers = (): Array<string | undefined> => seen.filter((s) => !/\/oauth2?\/|\/api\/token|login\.microsoftonline/.test(s.url)).map((s) => s.auth);

const dropboxDefs = (transport: DropboxTransport): ToolDefinition[] => ["list_folder", "create_folder", "upload_file", "download_file"].map((action) => def({ tool_id: "dropbox", action, credential_ref: "JARVIS_DROPBOX_TOKEN", transport }));
const newDropbox = (): DropboxTransport => new DropboxTransport({ refreshToken: async () => GLOBAL_REFRESH, appKey: async () => "app-key-test", appSecret: async () => "app-secret-test" });
const DROPBOX_PROVIDER = { JARVIS_DROPBOX_TOKEN: LEGACY_STATIC };

describe("A: kilde-markoeren fra gatewayen", () => {
  const ctxOf = async (options: ConstructorParameters<typeof ToolGateway>[5], extra: Partial<ToolDefinition> = {}): Promise<ToolInvocationContext> => {
    const transport = new ContextTransport();
    const gw = gatewayWith(options, { REF_A: "static-a", INTERNAL_REF: "internal-const" }, [def({ tool_id: "srcprobe", action: "read", credential_ref: "REF_A", transport, ...extra })]);
    expect((await run(gw, "srcprobe", "read")).ok).toBe(true);
    return transport.contexts[0] as ToolInvocationContext;
  };

  it("en verdi fra per-org-hvelvet bærer markøren org", async () => {
    const ctx = await ctxOf({ orgSecrets: new SpyResolver("enforce", ORG) });
    expect(ctx.credential_source).toBe("org");
  });

  it("legacy-utfall (observe, uregistrert ref) bærer markøren legacy og credentialen er den eldre", async () => {
    const transport = new ContextTransport();
    const gw = gatewayWith({ orgSecrets: new SpyResolver("observe", LEGACY) }, { REF_A: "static-a" }, [def({ tool_id: "srcprobe", action: "read", credential_ref: "REF_A", transport })]);
    expect((await run(gw, "srcprobe", "read")).ok).toBe(true);
    expect(transport.contexts[0]?.credential_source).toBe("legacy");
    expect(transport.credentials).toEqual(["static-a"]);
  });

  it("uten orgSecrets (flagg AV) har konteksten INGEN markør: identisk med main", async () => {
    const ctx = await ctxOf({});
    expect("credential_source" in ctx).toBe(false);
  });

  it("en intern markør-ref (internalRefs) går aldri gjennom resolveren og er legacy", async () => {
    const resolver = new SpyResolver("enforce", ORG);
    const transport = new ContextTransport();
    const binding = { owner_person_id: OWNER, owner_tenants: [T], internalRefs: new Set(["INTERNAL_REF"]) };
    const gw = gatewayWith({ orgSecrets: resolver, credentialBinding: binding }, { INTERNAL_REF: "internal-const" }, [def({ tool_id: "srcprobe", action: "read", credential_ref: "INTERNAL_REF", transport })]);
    expect((await run(gw, "srcprobe", "read")).ok).toBe(true);
    expect(resolver.requests.length).toBe(0);
    expect(transport.contexts[0]?.credential_source).toBe("legacy");
    expect(transport.credentials).toEqual(["internal-const"]);
  });
});

describe("B: Dropbox bruker org-verdien som den er", () => {
  it("list_folder: ingen utveksling mot den globale refresh-konfigen, og forespørselen bærer org-verdien", async () => {
    const gw = gatewayWith({ orgSecrets: new SpyResolver("enforce", ORG) }, DROPBOX_PROVIDER, dropboxDefs(newDropbox()));
    const res = await run(gw, "dropbox", "list_folder", { path: "" });
    expect(res.ok).toBe(true);
    expect(exchanges("https://api.dropboxapi.com")).toEqual([]);
    expect(bearers()).toEqual([`Bearer ${ORG_VALUE}`]);
  });

  it("create_folder: samme (det fjerde bruksstedet)", async () => {
    const gw = gatewayWith({ orgSecrets: new SpyResolver("enforce", ORG) }, DROPBOX_PROVIDER, dropboxDefs(newDropbox()));
    expect((await run(gw, "dropbox", "create_folder", { path: "/ny" })).ok).toBe(true);
    expect(exchanges("https://api.dropboxapi.com")).toEqual([]);
    expect(bearers()).toEqual([`Bearer ${ORG_VALUE}`]);
  });

  it("upload_file og download_file: samme (alle bruksstedene for innhold)", async () => {
    const gw = gatewayWith({ orgSecrets: new SpyResolver("enforce", ORG) }, DROPBOX_PROVIDER, dropboxDefs(newDropbox()));
    expect((await run(gw, "dropbox", "upload_file", { path: "/a.txt", content: "hei" })).ok).toBe(true);
    expect((await run(gw, "dropbox", "download_file", { path: "/a.txt" })).ok).toBe(true);
    expect(exchanges("https://api.dropboxapi.com")).toEqual([]);
    expect(bearers()).toEqual([`Bearer ${ORG_VALUE}`, `Bearer ${ORG_VALUE}`]);
  });

  it("paritet (legacy-utfall): den globale fornyelsesbanen brukes som før, med access-tokenet fra den globale refresh-konfigen", async () => {
    const gw = gatewayWith({ orgSecrets: new SpyResolver("observe", LEGACY) }, DROPBOX_PROVIDER, dropboxDefs(newDropbox()));
    expect((await run(gw, "dropbox", "list_folder", { path: "" })).ok).toBe(true);
    expect(exchanges("https://api.dropboxapi.com").length).toBe(1);
    expect(exchanges("https://api.dropboxapi.com")[0]?.body).toContain(`refresh_token=${GLOBAL_REFRESH}`);
    expect(bearers()).toEqual([`Bearer ${GLOBAL_ACCESS}`]);
  });

  it("paritet (flagg AV): nøyaktig som legacy-utfallet", async () => {
    const gw = gatewayWith({}, DROPBOX_PROVIDER, dropboxDefs(newDropbox()));
    expect((await run(gw, "dropbox", "list_folder", { path: "" })).ok).toBe(true);
    expect(exchanges("https://api.dropboxapi.com").length).toBe(1);
    expect(bearers()).toEqual([`Bearer ${GLOBAL_ACCESS}`]);
  });
});

describe("B: OneDrive og Outlook bruker org-verdien som den er", () => {
  const msAuth = (persist: (v: string) => Promise<void>): MicrosoftGraphAuth =>
    new MicrosoftGraphAuth({ refreshToken: async () => GLOBAL_REFRESH, clientId: async () => "client-id-test", clientSecret: async () => "client-secret-test", tenant: async () => "tenant-test", persist });
  const msDefs = (auth: MicrosoftGraphAuth): ToolDefinition[] => [
    def({ tool_id: "onedrive", action: "list_folder", credential_ref: "JARVIS_ONEDRIVE_TOKEN", transport: new OneDriveTransport(auth) }),
    def({ tool_id: "onedrive", action: "create_folder", credential_ref: "JARVIS_ONEDRIVE_TOKEN", transport: new OneDriveTransport(auth) }),
    def({ tool_id: "microsoft_outlook", action: "list_messages", credential_ref: "JARVIS_OUTLOOK_TOKEN", transport: new MicrosoftOutlookTransport(auth) }),
    def({ tool_id: "microsoft_outlook", action: "send_mail", credential_ref: "JARVIS_OUTLOOK_TOKEN", transport: new MicrosoftOutlookTransport(auth) })
  ];
  const MS_PROVIDER = { JARVIS_ONEDRIVE_TOKEN: LEGACY_STATIC, JARVIS_OUTLOOK_TOKEN: LEGACY_STATIC };

  it("ingen utveksling, ingen tilbakeskriving, og begge bærer org-verdien", async () => {
    const persist = vi.fn(async () => undefined);
    const gw = gatewayWith({ orgSecrets: new SpyResolver("enforce", ORG) }, MS_PROVIDER, msDefs(msAuth(persist)));
    expect((await run(gw, "onedrive", "list_folder", {})).ok).toBe(true);
    expect((await run(gw, "microsoft_outlook", "list_messages", {})).ok).toBe(true);
    expect(seen.filter((s) => s.url.startsWith("https://login.microsoftonline.com/"))).toEqual([]);
    expect(persist).not.toHaveBeenCalled();
    expect(bearers()).toEqual([`Bearer ${ORG_VALUE}`, `Bearer ${ORG_VALUE}`]);
  });

  it("create_folder (OneDrive) og send_mail (Outlook): også de bruker org-verdien uten utveksling og uten tilbakeskriving", async () => {
    const persist = vi.fn(async () => undefined);
    const gw = gatewayWith({ orgSecrets: new SpyResolver("enforce", ORG) }, MS_PROVIDER, msDefs(msAuth(persist)));
    expect((await run(gw, "onedrive", "create_folder", { name: "ny" })).ok).toBe(true);
    expect((await run(gw, "microsoft_outlook", "send_mail", { to: "post@example.org", subject: "hei", body: "test" })).ok).toBe(true);
    expect(seen.filter((s) => s.url.startsWith("https://login.microsoftonline.com/"))).toEqual([]);
    expect(persist).not.toHaveBeenCalled();
    expect(bearers()).toEqual([`Bearer ${ORG_VALUE}`, `Bearer ${ORG_VALUE}`]);
  });

  it("paritet (legacy-utfall): global utveksling, og rotasjonen persisteres som før", async () => {
    const persist = vi.fn(async () => undefined);
    const gw = gatewayWith({ orgSecrets: new SpyResolver("observe", LEGACY) }, MS_PROVIDER, msDefs(msAuth(persist)));
    expect((await run(gw, "onedrive", "list_folder", {})).ok).toBe(true);
    expect(seen.filter((s) => s.url.startsWith("https://login.microsoftonline.com/")).length).toBe(1);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(ROTATED);
    expect(bearers()).toEqual([`Bearer ${GLOBAL_ACCESS}`]);
  });
});

describe("C: en rotasjon fra en org-ref persisteres aldri", () => {
  const spotifyDef = (transport: SpotifyTransport): ToolDefinition => def({ tool_id: "spotify", action: "get_currently_playing", credential_ref: "JARVIS_SPOTIFY_REFRESH_TOKEN", transport });
  const newSpotify = (persist: (v: string) => Promise<void>): SpotifyTransport => new SpotifyTransport({ clientId: async () => "client-id-test", clientSecret: async () => "client-secret-test", persist });
  const rejectedLogs = (): Array<Record<string, unknown>> => errors.map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return {}; } }).filter((l) => l["msg"] === "oauth_refresh_token_persist_rejected");

  it("org-verdi (Spotify-refresh-token): vendor roterer, persist kalles ikke, koden logges, og kallet lykkes", async () => {
    const persist = vi.fn(async () => undefined);
    const gw = gatewayWith({ orgSecrets: new SpyResolver("enforce", ORG) }, { JARVIS_SPOTIFY_REFRESH_TOKEN: LEGACY_STATIC }, [spotifyDef(newSpotify(persist))]);
    const res = await run(gw, "spotify", "get_currently_playing", {});
    expect(res.ok).toBe(true);
    expect(persist).not.toHaveBeenCalled();
    const logs = rejectedLogs();
    expect(logs.length).toBe(1);
    expect(logs[0]).toMatchObject({ msg: "oauth_refresh_token_persist_rejected", provider: "spotify", code: "org_refresh_rotation_not_persisted" });
    // loggen bærer aldri en token-verdi
    const raw = errors.join("\n");
    for (const secret of [ORG_VALUE, ROTATED, LEGACY_STATIC, GLOBAL_ACCESS]) expect(raw).not.toContain(secret);
    expect(exchanges("https://accounts.spotify.com")[0]?.body).toContain(`refresh_token=${ORG_VALUE}`);
  });

  it("paritet (legacy): rotasjonen persisteres som før (en gang, med det nye tokenet), og ingen avvisning logges", async () => {
    const persist = vi.fn(async () => undefined);
    const gw = gatewayWith({ orgSecrets: new SpyResolver("observe", LEGACY) }, { JARVIS_SPOTIFY_REFRESH_TOKEN: LEGACY_STATIC }, [spotifyDef(newSpotify(persist))]);
    expect((await run(gw, "spotify", "get_currently_playing", {})).ok).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(ROTATED);
    expect(rejectedLogs()).toEqual([]);
  });

  it("paritet (flagg AV): persist kalles som før", async () => {
    const persist = vi.fn(async () => undefined);
    const gw = gatewayWith({}, { JARVIS_SPOTIFY_REFRESH_TOKEN: LEGACY_STATIC }, [spotifyDef(newSpotify(persist))]);
    expect((await run(gw, "spotify", "get_currently_playing", {})).ok).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
  });
});

describe("D: bearerFor og AccessTokenCache (enhet)", () => {
  const exchanger = () => {
    const calls: string[] = [];
    return { calls, exchange: async (rt: string) => { calls.push(rt); return { access_token: GLOBAL_ACCESS, expires_in: 3600, refresh_token: ROTATED }; } };
  };

  it("kilde org: credentialen brukes uendret, og verken refresh-resolveren eller utvekslingen kalles", async () => {
    const ex = exchanger();
    const cache = new AccessTokenCache(ex, { label: "unit" });
    const resolver = vi.fn(async () => GLOBAL_REFRESH);
    expect(await bearerFor(ORG_VALUE, resolver, cache, "org")).toEqual({ token: ORG_VALUE, mode: "static" });
    expect(resolver).not.toHaveBeenCalled();
    expect(ex.calls).toEqual([]);
  });

  it("kilde legacy og ingen kilde: den globale fornyelsesbanen som før", async () => {
    for (const source of ["legacy", undefined] as const) {
      const ex = exchanger();
      const cache = new AccessTokenCache(ex, { label: "unit" });
      const resolver = vi.fn(async () => GLOBAL_REFRESH);
      expect(await bearerFor(LEGACY_STATIC, resolver, cache, source)).toEqual({ token: GLOBAL_ACCESS, mode: "refresh" });
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(ex.calls).toEqual([GLOBAL_REFRESH]);
    }
  });

  it("cache.get med kilde org: persist kalles ikke og koden logges; uten kilde persisteres rotasjonen", async () => {
    const persistOrg = vi.fn(async () => undefined);
    await new AccessTokenCache(exchanger(), { label: "unit", persist: persistOrg }).get(ORG_VALUE, { source: "org" });
    expect(persistOrg).not.toHaveBeenCalled();
    expect(errors.some((l) => l.includes("org_refresh_rotation_not_persisted"))).toBe(true);
    errors = [];
    const persistLegacy = vi.fn(async () => undefined);
    await new AccessTokenCache(exchanger(), { label: "unit", persist: persistLegacy }).get(GLOBAL_REFRESH);
    expect(persistLegacy).toHaveBeenCalledWith(ROTATED);
    await new AccessTokenCache(exchanger(), { label: "unit", persist: persistLegacy }).get(GLOBAL_REFRESH, { source: "legacy" });
    expect(persistLegacy).toHaveBeenCalledTimes(2);
    expect(errors.some((l) => l.includes("org_refresh_rotation_not_persisted"))).toBe(false);
  });
});
