import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { generateTestKey, signJws, type TestAlg, type TestKey } from "./jose-test.ts";

/**
 * WP-MC1a K9: en liten, DETERMINISTISK fake OIDC-IdP på loopback (ekte HTTP via `node:http`; ingen mocking av fetch). Kun testhjelper (aldri i src/, D-396). Den implementerer akkurat nok av OpenID Connect til at
 * den generiske klienten kan kjøres ende-til-ende: discovery, JWKS (med nøkkelrotasjon), `/authorize` (authorization code + PKCE S256, state, nonce; «innloggingen» er øyeblikkelig som den forhåndsvalgte brukeren),
 * `/token` (enkeltbruk-kode, PKCE-verifisering, public eller konfidensiell klient) og id_token signert med ekte RS256/ES256. Nøklene genereres ved kjøring.
 *
 * Misbruk simuleres uten å fork'e IdP-en: `override.*` kan svare annerledes per endepunkt (feilstatus, hengende svar, for stor kropp, omdirigering, feil innholdstype), `claims` kan endre id_token-claims, og `sign`
 * kan levere et helt annet token (`alg=none`, HS256 med offentlig nøkkel, feil `kid`). `stop()`/`start()` simulerer et IdP-avbrudd på SAMME port.
 */
export interface FakeUser {
  sub: string;
  acr?: string;
  amr?: string[];
  /** Sekunder siden brukeren sist autentiserte (default 5). */
  authAgeSeconds?: number;
  email?: string;
  email_verified?: boolean;
  extraClaims?: Record<string, unknown>;
}

export interface FakeReply {
  status?: number;
  json?: unknown;
  raw?: string;
  contentType?: string;
  headers?: Record<string, string>;
  delayMs?: number;
  hang?: boolean;
  /** Fyller kroppen med minst så mange byte (gyldig JSON-streng som verdi). */
  oversizeBytes?: number;
  /** Send kroppen i biter uten Content-Length (Transfer-Encoding: chunked), slik at størrelsesgrensen må håndheves under lesingen. */
  chunked?: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  form: Record<string, string>;
  hasBasicAuth: boolean;
  at: number;
}

export interface FakeIdpOptions {
  /** Sti under verten som er en del av utstederen (f.eks. `/realm`); default tom. */
  issuerPath?: string;
  clientId?: string;
  /** Satt = konfidensiell klient (hemmelighet kreves på tokenendepunktet). */
  clientSecret?: string;
  redirectUris?: string[];
  alg?: TestAlg;
  port?: number;
  /** Annonser RFC 9207 `iss` i autorisasjonssvaret (`authorization_response_iss_parameter_supported`). */
  issParameter?: boolean;
  /** Annonserte PKCE-metoder; `false` = feltet utelates fra discovery. */
  pkceMethods?: string[] | false;
  /** Krev PKCE på /authorize og /token (default true). */
  enforcePkce?: boolean;
  /** Levetid på id_token i sekunder (default 300). */
  tokenLifetimeSeconds?: number;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string | undefined;
  nonce: string | undefined;
  user: FakeUser;
  redeemed: boolean;
}

export interface TokenCallContext {
  form: Record<string, string>;
  pending: PendingCode | undefined;
}

export class FakeIdp {
  readonly clientId: string;
  readonly clientSecret: string | undefined;
  readonly redirectUris: string[];
  readonly keys: TestKey[] = [];
  readonly requests: RecordedRequest[] = [];
  /** Kall til tokenendepunktet (for å bevise at ingen flere kall gjøres etter en avvisning). */
  tokenCalls = 0;

  user: FakeUser = { sub: "fake-user-1", acr: "phr", amr: ["hwk"] };

  override: {
    discovery?: (doc: Record<string, unknown>) => FakeReply | undefined;
    jwks?: (jwks: { keys: unknown[] }) => FakeReply | undefined;
    authorize?: (query: Record<string, string>) => FakeReply | undefined;
    token?: (ctx: TokenCallContext) => FakeReply | undefined;
    tokenBody?: (body: Record<string, unknown>) => FakeReply | undefined;
  } = {};
  /** Endrer id_token-claims før signering (mutér og returner). */
  claims: ((claims: Record<string, unknown>, ctx: { nonce: string | undefined; user: FakeUser }) => Record<string, unknown>) | undefined;
  /** Leverer et helt annet token enn det normale (`alg=none`, HS256 med offentlig nøkkel, ...). */
  sign: ((claims: Record<string, unknown>, signingKey: TestKey) => string) | undefined;
  /** Overstyr `kid`/header på det normale tokenet. */
  header: Record<string, unknown> = {};

  private server: Server | undefined;
  private port: number;
  private readonly sockets = new Set<Socket>();
  private readonly codes = new Map<string, PendingCode>();
  private signingKey: TestKey;
  private readonly alg: TestAlg;
  private readonly options: Required<Pick<FakeIdpOptions, "issuerPath" | "issParameter" | "enforcePkce" | "tokenLifetimeSeconds">> & Pick<FakeIdpOptions, "pkceMethods">;

  constructor(options: FakeIdpOptions = {}) {
    this.clientId = options.clientId ?? "jarvis-test-client";
    this.clientSecret = options.clientSecret;
    this.redirectUris = options.redirectUris ?? ["http://127.0.0.1:3010/auth/oidc/callback"];
    this.alg = options.alg ?? "RS256";
    this.port = options.port ?? 0;
    this.options = {
      issuerPath: options.issuerPath ?? "",
      issParameter: options.issParameter ?? false,
      enforcePkce: options.enforcePkce ?? true,
      tokenLifetimeSeconds: options.tokenLifetimeSeconds ?? 300,
      ...(options.pkceMethods !== undefined ? { pkceMethods: options.pkceMethods } : {})
    };
    this.signingKey = generateTestKey(this.alg, "fake-key-1");
    this.keys.push(this.signingKey);
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get issuer(): string {
    return `${this.origin}${this.options.issuerPath}`;
  }

  get currentKey(): TestKey {
    return this.signingKey;
  }

  async start(): Promise<void> {
    if (this.server !== undefined) return;
    const server = createServer((req, res) => void this.handle(req, res));
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", () => resolve());
    });
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Nøkkelrotasjon: genererer en ny signeringsnøkkel (den gamle blir i JWKS til `retireKey`). */
  rotate(alg: TestAlg = this.alg): TestKey {
    const next = generateTestKey(alg, `fake-key-${this.keys.length + 1}`);
    this.keys.push(next);
    this.signingKey = next;
    return next;
  }

  retireKey(kid: string): void {
    const index = this.keys.findIndex((k) => k.kid === kid);
    if (index >= 0 && this.keys.length > 1) this.keys.splice(index, 1);
  }

  /** Åpner `/authorize` som en nettleser ville gjort (uten å følge omdirigeringen) og gir tilbake callback-adressen IdP-en sendte brukeren til. */
  async browse(authorizationUrl: string): Promise<{ status: number; location: string | undefined }> {
    const response = await fetch(authorizationUrl, { redirect: "manual" });
    await response.arrayBuffer().catch(() => undefined);
    return { status: response.status, location: response.headers.get("location") ?? undefined };
  }

  requestsTo(path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.path === `${this.options.issuerPath}${path}`);
  }

  private discoveryDocument(): Record<string, unknown> {
    const base = this.issuer;
    const doc: Record<string, unknown> = {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      jwks_uri: `${base}/jwks`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: [this.alg],
      token_endpoint_auth_methods_supported: this.clientSecret === undefined ? ["none"] : ["client_secret_basic", "client_secret_post"],
      authorization_response_iss_parameter_supported: this.options.issParameter
    };
    if (this.options.pkceMethods !== false) doc["code_challenge_methods_supported"] = this.options.pkceMethods ?? ["S256"];
    return doc;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    const body = await readBody(req);
    const form = Object.fromEntries(new URLSearchParams(body));
    const query = Object.fromEntries(url.searchParams);
    this.requests.push({ method: req.method ?? "GET", path: url.pathname, query, form, hasBasicAuth: (req.headers.authorization ?? "").toLowerCase().startsWith("basic "), at: Date.now() });
    const prefix = this.options.issuerPath;
    const route = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : undefined;
    try {
      if (req.method === "GET" && route === "/.well-known/openid-configuration") return await this.reply(res, this.override.discovery?.(this.discoveryDocument()) ?? { json: this.discoveryDocument() });
      if (req.method === "GET" && route === "/jwks") {
        const jwks = { keys: this.keys.map((k) => k.publicJwk) as unknown[] };
        return await this.reply(res, this.override.jwks?.(jwks) ?? { json: jwks });
      }
      if (req.method === "GET" && route === "/authorize") return await this.authorize(res, query);
      if (req.method === "POST" && route === "/token") return await this.token(req, res, form);
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  }

  private async authorize(res: ServerResponse, query: Record<string, string>): Promise<void> {
    const overridden = this.override.authorize?.(query);
    if (overridden !== undefined) return this.reply(res, overridden);
    const redirectUri = query["redirect_uri"];
    if (query["client_id"] !== this.clientId || redirectUri === undefined || !this.redirectUris.includes(redirectUri)) return this.reply(res, { status: 400, json: { error: "invalid_request" } });
    const fail = (error: string): Promise<void> => this.redirect(res, redirectUri, { error, ...(query["state"] !== undefined ? { state: query["state"] } : {}) });
    if (query["response_type"] !== "code") return fail("unsupported_response_type");
    if (!(query["scope"] ?? "").split(" ").includes("openid")) return fail("invalid_scope");
    if (this.options.enforcePkce && (query["code_challenge"] === undefined || query["code_challenge_method"] !== "S256")) return fail("invalid_request");
    if (query["state"] === undefined) return fail("invalid_request");
    const code = randomBytes(24).toString("base64url");
    this.codes.set(code, { clientId: this.clientId, redirectUri, codeChallenge: query["code_challenge"], nonce: query["nonce"], user: this.user, redeemed: false });
    return this.redirect(res, redirectUri, { code, state: query["state"], ...(this.options.issParameter ? { iss: this.issuer } : {}) });
  }

  private redirect(res: ServerResponse, redirectUri: string, params: Record<string, string>): Promise<void> {
    const target = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    res.writeHead(302, { location: target.toString(), "cache-control": "no-store" });
    res.end();
    return Promise.resolve();
  }

  private async token(req: IncomingMessage, res: ServerResponse, form: Record<string, string>): Promise<void> {
    this.tokenCalls += 1;
    const pending = this.codes.get(form["code"] ?? "");
    const early = this.override.token?.({ form, pending });
    if (early !== undefined) return this.reply(res, early);
    const invalid = (error = "invalid_grant"): Promise<void> => this.reply(res, { status: 400, json: { error } });
    if (!this.clientAuthenticated(req, form)) return this.reply(res, { status: 401, json: { error: "invalid_client" } });
    if (form["grant_type"] !== "authorization_code") return invalid("unsupported_grant_type");
    if (pending === undefined || pending.redeemed) return invalid();
    pending.redeemed = true;
    if (form["redirect_uri"] !== pending.redirectUri) return invalid();
    if (this.options.enforcePkce) {
      const verifier = form["code_verifier"];
      const expected = pending.codeChallenge;
      if (verifier === undefined || expected === undefined) return invalid();
      const actual = createHash("sha256").update(verifier).digest("base64url");
      const a = Buffer.from(actual);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return invalid();
    }
    const accessToken = `at-${randomBytes(12).toString("base64url")}`;
    const nowS = Math.floor(Date.now() / 1000);
    const user = pending.user;
    let claims: Record<string, unknown> = {
      iss: this.issuer,
      sub: user.sub,
      aud: this.clientId,
      exp: nowS + this.options.tokenLifetimeSeconds,
      iat: nowS,
      auth_time: nowS - (user.authAgeSeconds ?? 5),
      ...(pending.nonce !== undefined ? { nonce: pending.nonce } : {}),
      ...(user.acr !== undefined ? { acr: user.acr } : {}),
      ...(user.amr !== undefined ? { amr: user.amr } : {}),
      ...(user.email !== undefined ? { email: user.email } : {}),
      ...(user.email_verified !== undefined ? { email_verified: user.email_verified } : {}),
      at_hash: createHash("sha256").update(accessToken, "ascii").digest().subarray(0, 16).toString("base64url"),
      ...(user.extraClaims ?? {})
    };
    if (this.claims) claims = this.claims(claims, { nonce: pending.nonce, user });
    const idToken = this.sign ? this.sign(claims, this.signingKey) : signJws(this.signingKey, claims, this.header);
    const response: Record<string, unknown> = { access_token: accessToken, token_type: "Bearer", expires_in: 300, id_token: idToken };
    return this.reply(res, this.override.tokenBody?.(response) ?? { json: response, headers: { "cache-control": "no-store" } });
  }

  private clientAuthenticated(req: IncomingMessage, form: Record<string, string>): boolean {
    if (this.clientSecret === undefined) return form["client_id"] === this.clientId;
    const header = req.headers.authorization;
    if (header !== undefined && header.toLowerCase().startsWith("basic ")) {
      const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
      const separator = decoded.indexOf(":");
      if (separator < 0) return false;
      return safeEqual(decodeURIComponent(decoded.slice(0, separator)), this.clientId) && safeEqual(decodeURIComponent(decoded.slice(separator + 1)), this.clientSecret);
    }
    return form["client_id"] === this.clientId && safeEqual(form["client_secret"] ?? "", this.clientSecret);
  }

  private async reply(res: ServerResponse, reply: FakeReply): Promise<void> {
    if (reply.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
    if (reply.hang) return; // svarer aldri; stop() river forbindelsen
    const contentType = reply.contentType ?? "application/json";
    let payload = reply.raw ?? JSON.stringify(reply.json ?? {});
    if (reply.oversizeBytes !== undefined) payload = JSON.stringify({ padding: "x".repeat(reply.oversizeBytes) });
    res.writeHead(reply.status ?? 200, { "content-type": contentType, ...(reply.headers ?? {}) });
    if (reply.chunked) {
      for (let offset = 0; offset < payload.length; offset += 1024) {
        if (!res.write(payload.slice(offset, offset + 1024))) await new Promise((resolve) => res.once("drain", resolve));
        if (res.destroyed) return;
      }
      res.end();
      return;
    }
    res.end(payload);
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

export async function startFakeIdp(options: FakeIdpOptions = {}): Promise<FakeIdp> {
  const idp = new FakeIdp(options);
  await idp.start();
  return idp;
}
