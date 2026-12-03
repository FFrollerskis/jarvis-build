import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

/**
 * WP-MC5a: lokal FAKE Infisical-server for PLATFORM-leseren (ekte `node:http` paa loopback, ingen nettverk ut av maskinen). Etterligner KUN det delsettet `InfisicalPlatformSecretProvider` bruker:
 * universal-auth-login, `/api/v3/secrets/raw` (liste) og `/api/v3/secrets/raw/{navn}` (GET/PATCH/POST) med miljoe + mappe (`secretPath`). Alt er UBEKREFTET mot en ekte instans (se runbook): serveren er en
 * modell av det repoet allerede antar, ikke et bevis for leverandoerens oppfoersel.
 * Brytere: `leakValues` (en server som ignorerer `viewSecretValue=false`), `hideValues` (identiteten mangler `readValue`: plassholder + `secretValueHidden`), `expiresIn`, `failNext`, `rawNext` (ikke-JSON/feilformet
 * svar), `redirectNext`, `hugeNext`, `revokeTokens()`, `hostileMessage` (feilmeldinger som SITERER klienthemmeligheten/tokenet).
 * Alle verdier som seedes er syntetiske kanarifugler som testene sjekker at aldri havner utenfor `read`-resultatet.
 */
export interface PlatformFakeSecret { env: string; path: string; key: string; value: string; version: number; createdAt: string; updatedAt: string }
export interface PlatformLoggedRequest { method: string; path: string; query: Record<string, string>; body: unknown; auth: "ok" | "missing" | "wrong" }

const keyOf = (env: string, path: string, key: string): string => `${env}|${path}|${key}`;

export class FakePlatformInfisical {
  readonly clientId = `client-${randomBytes(4).toString("hex")}`;
  readonly clientSecret = `cs-${randomBytes(16).toString("hex")}`;
  readonly projectId = "proj-platform";
  /** Miljoene som finnes i prosjektet (slug). */
  readonly environments = new Set(["dev", "staging", "prod"]);
  /** Mapper per miljoe. Roten `/` finnes alltid. */
  readonly folders = new Set<string>();
  readonly requests: PlatformLoggedRequest[] = [];
  readonly secrets = new Map<string, PlatformFakeSecret>();
  leakValues = false;
  hideValues = false;
  expiresIn: unknown = 7200;
  loginCount = 0;
  loginBody: ((accessToken: string) => unknown) | null = null;
  /** Hvis satt: feilmeldinger i alle feilsvar siterer denne teksten (klienthemmelighet/token) - testene beviser at den aldri slipper ut. */
  hostileMessage: (() => string) | null = null;
  clock: () => number = () => Date.now();
  baseUrl = "";
  private tokens = new Set<string>();
  private lastIssued: string | null = null;
  private readonly failures: Array<{ pattern: RegExp; status: number; remaining: number }> = [];
  private readonly raws: Array<{ pattern: RegExp; status: number; text: string; remaining: number; contentType: string }> = [];
  private readonly redirects: Array<{ pattern: RegExp; status: number; location: string; remaining: number }> = [];
  private readonly huge: Array<{ pattern: RegExp; remaining: number }> = [];
  private server: Server | undefined;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res).catch(() => this.send(res, 500, { message: "fake error" })));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server?.closeAllConnections?.();
  }

  reset(): void {
    this.requests.length = 0;
    this.secrets.clear();
    this.folders.clear();
    this.failures.length = 0;
    this.raws.length = 0;
    this.redirects.length = 0;
    this.huge.length = 0;
    this.leakValues = false;
    this.hideValues = false;
    this.expiresIn = 7200;
    this.loginCount = 0;
    this.loginBody = null;
    this.hostileMessage = null;
    this.tokens = new Set();
    this.lastIssued = null;
  }

  revokeTokens(): void {
    this.tokens = new Set();
  }

  /** Det SISTE utstedte tokenet (testene sjekker at det aldri havner i et resultat). */
  get issuedToken(): string | null {
    return this.lastIssued;
  }

  seed(env: string, path: string, key: string, value: string, opts: { ageDays?: number; version?: number } = {}): void {
    if (path !== "/") this.folders.add(`${env}|${path}`);
    const stamp = new Date(this.clock() - (opts.ageDays ?? 0) * 86_400_000).toISOString();
    this.secrets.set(keyOf(env, path, key), { env, path, key, value, version: opts.version ?? 1, createdAt: stamp, updatedAt: stamp });
  }

  addFolder(env: string, path: string): void {
    this.folders.add(`${env}|${path}`);
  }

  failNext(pattern: RegExp, status: number, times = 1): void {
    this.failures.push({ pattern, status, remaining: times });
  }

  rawNext(pattern: RegExp, status: number, text: string, times = 1, contentType = "application/json"): void {
    this.raws.push({ pattern, status, text, remaining: times, contentType });
  }

  redirectNext(pattern: RegExp, status: number, location: string, times = 1): void {
    this.redirects.push({ pattern, status, location, remaining: times });
  }

  hugeNext(pattern: RegExp, times = 1): void {
    this.huge.push({ pattern, remaining: times });
  }

  requestsMatching(method: string, pattern: RegExp): PlatformLoggedRequest[] {
    return this.requests.filter((r) => r.method === method && pattern.test(r.path));
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  }

  private error(res: ServerResponse, status: number, message: string): void {
    this.send(res, status, { message: this.hostileMessage ? `${message}: ${this.hostileMessage()}` : message });
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    if (text.length === 0) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  private view(s: PlatformFakeSecret, hide: boolean): Record<string, unknown> {
    return {
      id: `sec-${s.key}`, secretKey: s.key, secretValue: hide ? "<hidden-by-infisical>" : s.value, secretValueHidden: hide, version: s.version, type: "shared",
      createdAt: s.createdAt, updatedAt: s.updatedAt, secretPath: s.path, environment: s.env, tags: [], secretComment: ""
    };
  }

  private folderExists(env: string, path: string): boolean {
    return path === "/" || this.folders.has(`${env}|${path}`);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake");
    const query = Object.fromEntries(url.searchParams.entries());
    const body = req.method === "GET" ? null : await this.readBody(req);
    const header = req.headers["authorization"];
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : null;
    const auth: "ok" | "missing" | "wrong" = token === null ? "missing" : this.tokens.has(token) ? "ok" : "wrong";
    this.requests.push({ method: req.method ?? "GET", path: url.pathname, query, body: url.pathname.includes("/login") ? "(login)" : body, auth });
    const line = `${req.method} ${url.pathname}`;
    const redirect = this.redirects.find((f) => f.remaining > 0 && f.pattern.test(line));
    if (redirect) {
      redirect.remaining -= 1;
      res.writeHead(redirect.status, { location: redirect.location, "content-length": 0 });
      return void res.end();
    }
    const raw = this.raws.find((f) => f.remaining > 0 && f.pattern.test(line));
    if (raw) {
      raw.remaining -= 1;
      res.writeHead(raw.status, { "content-type": raw.contentType, "content-length": Buffer.byteLength(raw.text) });
      return void res.end(raw.text);
    }
    const huge = this.huge.find((f) => f.remaining > 0 && f.pattern.test(line));
    if (huge) {
      huge.remaining -= 1;
      const text = JSON.stringify({ secrets: [], pad: "x".repeat(1_100_000) });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      return void res.end(text);
    }
    const failure = this.failures.find((f) => f.remaining > 0 && f.pattern.test(line));
    if (failure) {
      failure.remaining -= 1;
      return this.error(res, failure.status, "forced failure");
    }
    if (req.method === "POST" && url.pathname === "/api/v1/auth/universal-auth/login") {
      const b = (body ?? {}) as { clientId?: string; clientSecret?: string };
      if (b.clientId !== this.clientId || b.clientSecret !== this.clientSecret) return this.error(res, 401, `Invalid credentials for ${typeof b.clientSecret === "string" ? b.clientSecret : ""}`);
      this.loginCount += 1;
      const accessToken = `at-${randomBytes(12).toString("hex")}`;
      this.tokens.add(accessToken);
      this.lastIssued = accessToken;
      return this.send(res, 200, this.loginBody ? this.loginBody(accessToken) : { accessToken, expiresIn: this.expiresIn, accessTokenMaxTTL: 43200, tokenType: "Bearer" });
    }
    if (auth !== "ok") return this.error(res, 401, token ? `Unauthorized token ${token}` : "Unauthorized");
    const projectId = query["workspaceId"] ?? (body as { workspaceId?: string } | null)?.workspaceId;
    if (projectId !== this.projectId) return this.error(res, 403, "Forbidden: not a member of this project");
    const env = query["environment"] ?? (body as { environment?: string } | null)?.environment ?? "";
    const path = query["secretPath"] ?? (body as { secretPath?: string } | null)?.secretPath ?? "/";
    if (!this.environments.has(env)) return this.error(res, 404, "Environment not found");
    const hide = this.hideValues || (query["viewSecretValue"] === "false" && !this.leakValues);
    if (req.method === "GET" && url.pathname === "/api/v3/secrets/raw") {
      if (!this.folderExists(env, path)) return this.error(res, 404, "Folder not found");
      const secrets = [...this.secrets.values()].filter((s) => s.env === env && s.path === path).sort((a, b) => a.key.localeCompare(b.key)).map((s) => this.view(s, hide));
      return this.send(res, 200, { secrets, imports: [] });
    }
    const one = /^\/api\/v3\/secrets\/raw\/([^/]+)$/.exec(url.pathname);
    if (!one) return this.error(res, 404, "Not found");
    const name = decodeURIComponent(one[1]!);
    const existing = this.secrets.get(keyOf(env, path, name));
    if (req.method === "GET") return existing && this.folderExists(env, path) ? this.send(res, 200, { secret: this.view(existing, hide) }) : this.error(res, 404, "Secret not found");
    const value = (body as { secretValue?: unknown } | null)?.secretValue;
    if (typeof value !== "string") return this.error(res, 400, "secretValue required");
    if (req.method === "PATCH") {
      if (!existing) return this.error(res, 404, "Secret not found");
      existing.value = value;
      existing.version += 1;
      existing.updatedAt = new Date(this.clock()).toISOString();
      return this.send(res, 200, { secret: this.view(existing, true) });
    }
    if (req.method === "POST") {
      if (!this.folderExists(env, path)) return this.error(res, 404, "Folder not found");
      if (existing) return this.error(res, 400, "Secret already exists");
      const stamp = new Date(this.clock()).toISOString();
      const created: PlatformFakeSecret = { env, path, key: name, value, version: 1, createdAt: stamp, updatedAt: stamp };
      this.secrets.set(keyOf(env, path, name), created);
      return this.send(res, 200, { secret: this.view(created, true) });
    }
    return this.error(res, 404, "Not found");
  }
}
