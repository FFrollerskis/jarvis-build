import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * WP-MC1a: sondene som beviser at JARVIS_OIDC AV er atferdslikt main. Samme sondeliste kjøres (1) mot `apps/api/src/server.ts` fra MAIN (opptak til `fixtures/wpmc1a-main-baseline.json`, se differensialtesten for hvordan) og
 * (2) mot denne grenens server uten `deps.oidc`; svarene (status, ALLE headere unntatt de flyktige, normalisert kropp) må være identiske. Modulen importerer bevisst ikke serveren: den får `createApiServer` som argument, slik at
 * den samme fila kan kjøres mot begge kodebasene. Kun testhjelper.
 */
export interface ProbeSpec {
  name: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface ProbeResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type CreateServer = (deps: Record<string, unknown>) => Server;

const JSON_HEADERS = { "content-type": "application/json" };
const OWNER_LIST = JSON.stringify({ grant_token: "g-owner", action: "list", target_person: "p-owner" });

/** Enkeltforespørsler (hver mot en fersk server uten tidligere tilstand). */
export const PROBES: readonly ProbeSpec[] = [
  { name: "get /auth/oidc/start", method: "GET", path: "/auth/oidc/start" },
  { name: "get /auth/oidc/start med redirect_uri", method: "GET", path: "/auth/oidc/start?redirect_uri=http%3A%2F%2F127.0.0.1%3A3010%2Fauth%2Foidc%2Fcallback" },
  { name: "head /auth/oidc/start", method: "HEAD", path: "/auth/oidc/start" },
  { name: "post /auth/oidc/start", method: "POST", path: "/auth/oidc/start", headers: JSON_HEADERS, body: "{}" },
  { name: "get /auth/oidc/callback uten parametre", method: "GET", path: "/auth/oidc/callback" },
  { name: "get /auth/oidc/callback med code og state", method: "GET", path: "/auth/oidc/callback?code=abc&state=0123456789abcdef0123456789abcdef", headers: { cookie: "jarvis_oidc_bind=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } },
  { name: "get /auth/oidc/", method: "GET", path: "/auth/oidc/" },
  { name: "get /auth/oidc/annet/dypt", method: "GET", path: "/auth/oidc/annet/dypt" },
  { name: "get /auth/oidc (uten skråstrek)", method: "GET", path: "/auth/oidc" },
  { name: "post /owner/identity-links med eier-grant", method: "POST", path: "/owner/identity-links", headers: JSON_HEADERS, body: OWNER_LIST },
  { name: "post /owner/identity-links uten kropp", method: "POST", path: "/owner/identity-links", headers: JSON_HEADERS },
  { name: "get /owner/identity-links", method: "GET", path: "/owner/identity-links" },
  { name: "post /owner/business-tenants (dormant i main)", method: "POST", path: "/owner/business-tenants", headers: JSON_HEADERS, body: JSON.stringify({ grant_token: "g-owner", action: "preview", name: "Test" }) },
  { name: "post /devices/challenge uten enhetstjeneste", method: "POST", path: "/devices/challenge", headers: JSON_HEADERS, body: "{}" },
  { name: "get /ukjent", method: "GET", path: "/ukjent" }
];

/** Sekvenser mot en server med lav streng grense (3/min): flagg AV skal gi nøyaktig samme statuser som main (ingen ny streng rute). */
export const LIMIT_SEQUENCES: ReadonlyArray<{ name: string; method: string; path: string; body?: string; times: number }> = [
  { name: "6 x get /auth/oidc/start", method: "GET", path: "/auth/oidc/start", times: 6 },
  { name: "6 x get /auth/oidc/callback", method: "GET", path: "/auth/oidc/callback?state=0123456789abcdef0123456789abcdef", times: 6 },
  { name: "6 x post /devices/challenge (eksisterende streng rute)", method: "POST", path: "/devices/challenge", body: "{}", times: 6 },
  { name: "6 x get /ukjent", method: "GET", path: "/ukjent", times: 6 }
];

export function probeDeps(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    grants: {
      verify: async (token: string) =>
        token === "g-owner"
          ? { ok: true, grant: { person_id: "p-owner", tenant_id: "t-owner", channel: "web", auth_strength: "signed", session_id: "s-1", memory_space: "personal", device_id: "d-1" } }
          : { ok: false, reason: "grant_invalid" }
    },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    owner: { tenant_id: "t-owner", person_id: "p-owner" },
    ownerGate: (identity: { person_id: string; tenant_id: string }) => identity.person_id === "p-owner" && identity.tenant_id === "t-owner",
    rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 },
    ...over
  };
}

const VOLATILE_HEADERS = new Set(["date", "x-request-id", "connection", "keep-alive", "content-length", "transfer-encoding"]);

function normalizeBody(text: string): string {
  return text.replace(/"request_id":"[^"]*"/g, '"request_id":"<rid>"');
}

async function listen(create: CreateServer, deps: Record<string, unknown>): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = create(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

async function fire(origin: string, spec: { method: string; path: string; headers?: Record<string, string> | undefined; body?: string | undefined }): Promise<ProbeResult> {
  const response = await fetch(`${origin}${spec.path}`, { method: spec.method, redirect: "manual", headers: spec.headers ?? {}, ...(spec.body !== undefined ? { body: spec.body } : {}) });
  const text = await response.text();
  const headers: Record<string, string> = {};
  for (const [name, value] of [...response.headers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (VOLATILE_HEADERS.has(name)) continue;
    // sekunder igjen i grensevinduet svinger med klokken: kun tilstedeværelsen er stabil
    headers[name] = name === "retry-after" ? "<n>" : value;
  }
  return { status: response.status, headers, body: normalizeBody(text) };
}

export interface ProbeRun {
  single: Record<string, ProbeResult>;
  limits: Record<string, ProbeResult[]>;
}

/** Kjører alle sonder mot `create`-serveren. En FERSK server per enkeltsonde og per sekvens (ingen delt grensetilstand). */
export async function runProbes(create: CreateServer, extraDeps: Record<string, unknown> = {}): Promise<ProbeRun> {
  const single: Record<string, ProbeResult> = {};
  for (const spec of PROBES) {
    const server = await listen(create, probeDeps(extraDeps));
    try {
      single[spec.name] = await fire(server.origin, spec);
    } finally {
      await server.close();
    }
  }
  const limits: Record<string, ProbeResult[]> = {};
  for (const sequence of LIMIT_SEQUENCES) {
    const server = await listen(create, probeDeps({ rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 3, perDevicePerMinute: 100_000 }, ...extraDeps }));
    try {
      const results: ProbeResult[] = [];
      for (let i = 0; i < sequence.times; i += 1) results.push(await fire(server.origin, { method: sequence.method, path: sequence.path, headers: sequence.body !== undefined ? JSON_HEADERS : undefined, body: sequence.body }));
      limits[sequence.name] = results;
    } finally {
      await server.close();
    }
  }
  return { single, limits };
}
