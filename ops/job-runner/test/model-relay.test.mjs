import http from "node:http";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EgressProxy } from "../egress-proxy.mjs";
import { validateConfig } from "../lib/config.mjs";
import { MODEL_RELAY_BASE_URL, MODEL_RELAY_HOST } from "../lib/spec.mjs";
import { createHarness } from "./support/harness.mjs";

/**
 * WP-SECFIX7 (M2/M4): den smale HTTP-videresendingen til modellreléet i egress-proxyen, og runnerens regler på en vert med relé. Kun loopback: reléet er en falsk opptaker, CONNECT-oppkoblinger omdirigeres.
 * Vertsnavnet `jarvis-model-relay.internal` slås aldri opp; proxyen kjenner det selv.
 */

const LOOPBACK_CLIENTS = [{ network: "127.0.0.0", prefix: 8 }];
const BASE = `http://${MODEL_RELAY_HOST}`;
const ticketOf = (fill) => `jrt_${fill.repeat(43).slice(0, 43)}`;
const TICKET = ticketOf("a");
/** Ser ut som en leverandørnøkkel, satt sammen ved kjøring (aldri en ekte-formet literal i repoet). */
const FAKE_PROVIDER_KEY = ["sk", "ant", "x".repeat(40)].join("-");

let upstream; let upstreamPort; let received; let upstreamHandler; let proxy; let proxyPort; let events; let echo; let echoPort;
const sockets = [];

beforeEach(async () => {
  received = []; events = [];
  upstreamHandler = (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); };
  upstream = http.createServer((req, res) => {
    const chunks = [];
    const entry = { method: req.method, url: req.url, rawHeaders: req.rawHeaders, headers: req.headers, body: "", aborted: false };
    received.push(entry);
    res.on("close", () => { if (!res.writableFinished) entry.aborted = true; });
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { entry.body = Buffer.concat(chunks).toString("utf8"); upstreamHandler(req, res, entry); });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamPort = upstream.address().port;
  echo = net.createServer((s) => { s.on("data", (d) => s.write(d)); s.on("error", () => undefined); });
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  echoPort = echo.address().port;
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await proxy?.stop();
  proxy = undefined;
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  await new Promise((r) => echo.close(r));
});

async function startProxy(options = {}) {
  proxy = new EgressProxy({
    allow: ["github.com:443", "api.anthropic.com:443", "eu.api.anthropic.com:443", `${MODEL_RELAY_HOST}:443`, `${MODEL_RELAY_HOST}:80`, "localhost.localdomain:80"],
    allowedClientCidrs: LOOPBACK_CLIENTS,
    modelRelay: { upstreamPort, maxBodyBytes: 4_096 },
    resolve: async () => ["140.82.112.3"],
    connect: () => net.connect(echoPort, "127.0.0.1"),
    onEvent: (e) => events.push(e),
    ...options
  });
  proxyPort = (await proxy.start(0, "127.0.0.1")).port;
}

/** Sender rå bytes til proxyen og samler alt til tilkoblingen lukkes (svaret har alltid `Connection: close`). */
function rawExchange(bytes, { timeoutMs = 4_000, stopAfterHead = false } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    sockets.push(socket);
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const text = buf.toString("utf8");
      // Node kvitterer `Expect: 100-continue` med en mellomstatus før behandleren får forespørselen: det endelige svaret er den første statusen over 1xx.
      const status = [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => Number(m[1])).find((n) => n >= 200) ?? 0;
      resolve({ status, text, socket });
    };
    const timer = setTimeout(() => { finish(); socket.destroy(); }, timeoutMs);
    socket.on("data", (d) => { buf = Buffer.concat([buf, d]); if (stopAfterHead && buf.includes("\r\n\r\n")) finish(); });
    socket.on("close", finish);
    socket.on("error", () => finish());
    socket.write(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "latin1"));
  });
}

/** En gyldig videresendingsforespørsel; hver del kan overstyres. `headers` erstatter standard-hodene (i rekkefølge). */
function request({ method = "POST", target = `${BASE}/v1/messages?beta=true`, headers, body = '{"model":"m"}', ticket = TICKET, extra = [], noLength = false } = {}) {
  const lines = headers ?? [
    `Host: ${MODEL_RELAY_HOST}`,
    `x-api-key: ${ticket}`,
    "content-type: application/json",
    "anthropic-version: 2023-06-01",
    "anthropic-beta: claude-code-20250219,interleaved-thinking-2025-05-14",
    "accept: application/json",
    ...(noLength ? [] : [`content-length: ${Buffer.byteLength(body)}`]),
    ...extra
  ];
  return `${method} ${target} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n${body}`;
}

const reasons = () => events.filter((e) => e.event === "relay_denied" || e.event === "relay_failed").map((e) => e.reason);

describe("gyldig videresending", () => {
  it("POST /v1/messages?beta=true med billett: kun utvalgte headere når reléet, kroppen uendret, svaret kommer tilbake", async () => {
    await startProxy();
    const body = JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hei" }] });
    const r = await rawExchange(request({
      body,
      extra: ["authorization: Bearer should-not-travel", "cookie: a=b", "user-agent: claude-cli/2", "x-app: cli", "x-stainless-os: linux", "proxy-authorization: Basic Zm9v", "proxy-connection: keep-alive", "connection: keep-alive", "x-forwarded-for: 10.0.0.9"]
    }));
    expect(r.status).toBe(200);
    expect(r.text).toContain('{"ok":true}');
    expect(r.text.toLowerCase()).toContain("connection: close");
    expect(received).toHaveLength(1);
    const [up] = received;
    expect(up.method).toBe("POST");
    expect(up.url).toBe("/v1/messages?beta=true");
    expect(up.body).toBe(body);
    const names = up.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()).sort();
    expect(names).toEqual(["accept", "anthropic-beta", "anthropic-version", "connection", "content-length", "content-type", "host", "x-api-key"]);
    expect(up.headers["x-api-key"]).toBe(TICKET);
    expect(up.headers.host).toBe(MODEL_RELAY_HOST);
    expect(up.headers.connection).toBe("close");
    expect(events.some((e) => e.event === "relay_forwarded")).toBe(true);
    // Logg: ingen headerverdier eller kropp.
    expect(JSON.stringify(events)).not.toContain(TICKET);
    expect(JSON.stringify(events)).not.toContain("hei");
  });

  it("de andre tillatte målene: /v1/messages uten query og /relay/health (uten content-type)", async () => {
    await startProxy();
    expect((await rawExchange(request({ target: `${BASE}/v1/messages` }))).status).toBe(200);
    upstreamHandler = (_req, res) => { res.writeHead(204); res.end(); };
    const health = await rawExchange(request({ target: `${BASE}/relay/health`, body: "", headers: [`Host: ${MODEL_RELAY_HOST}`, `x-api-key: ${TICKET}`, "content-length: 0"] }));
    expect(health.status).toBe(204);
    expect(received.map((e) => e.url)).toEqual(["/v1/messages", "/relay/health"]);
    expect(received[1].rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()).sort()).toEqual(["connection", "content-length", "host", "x-api-key"]);
  });

  it("svaret strømmes (ikke bufret), og et svar lengre enn forespørselsfristen kuttes ikke", async () => {
    await startProxy({ headersTimeoutMs: 500, requestTimeoutMs: 700, timeoutCheckIntervalMs: 100 });
    let release;
    const gate = new Promise((r) => { release = r; });
    upstreamHandler = async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "x=1", "x-internal": "nei" });
      res.write("event: message_start\n\n");
      await gate;
      await new Promise((r) => setTimeout(r, 1_200));
      res.end("event: message_stop\n\n");
    };
    const socket = net.connect(proxyPort, "127.0.0.1");
    sockets.push(socket);
    let seen = "";
    const closed = new Promise((r) => socket.on("close", r));
    socket.on("data", (d) => { seen += d.toString("utf8"); });
    socket.write(request());
    await expect.poll(() => seen.includes("message_start"), { timeout: 3_000 }).toBe(true);
    expect(seen).not.toContain("message_stop");
    release();
    await closed;
    expect(seen).toContain("message_stop");
    expect(seen.endsWith("0\r\n\r\n")).toBe(true); // komplett chunked-svar
    expect(seen.toLowerCase()).toContain("content-type: text/event-stream");
    expect(seen.toLowerCase()).not.toContain("set-cookie");
    expect(seen).not.toContain("x-internal");
  }, 15_000);
});

/** Hver av disse skal nektes med nøyaktig status, og INGENTING skal nå reléet. */
const REFUSED = [
  ...["GET", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"].map((method) => ({ name: `metode ${method}`, req: { method }, status: 405 })),
  ...[
    "/v1/messages", "/v1/messages?beta=true", `${BASE}/v1/messages/count_tokens`, `${BASE}/v1/messages/batches`, `${BASE}/v1/models`, `${BASE}/v1/files`, `${BASE}/`, `${BASE}/v1/messages/`, `${BASE}//v1/messages`,
    `${BASE}/v1/../v1/messages`, `${BASE}/v1/%6dessages`, `${BASE}/v1/messages?beta=true&x=1`, `${BASE}/v1/messages?beta=false`, `${BASE}/v1/messages#x`, `${BASE}:80/v1/messages`, `${BASE}./v1/messages`,
    `http://${MODEL_RELAY_HOST.toUpperCase()}/v1/messages`, `https://${MODEL_RELAY_HOST}/v1/messages`, `http://user@${MODEL_RELAY_HOST}/v1/messages`, `http://${MODEL_RELAY_HOST}@127.0.0.1/v1/messages`,
    `http://${MODEL_RELAY_HOST}.example.com/v1/messages`, "http://127.0.0.1:8790/v1/messages", "http://localhost/relay/health", "http://api.anthropic.com/v1/messages", "http://example.com/v1/messages"
  ].map((target) => ({ name: `mål ${target}`, req: { target }, status: 403 })),
  { name: "Host mangler vertsnavnet (annen vert)", req: { headers: ["Host: 127.0.0.1", `x-api-key: ${TICKET}`, "content-type: application/json", "content-length: 13"] }, status: 400 },
  { name: "Host med port", req: { headers: [`Host: ${MODEL_RELAY_HOST}:80`, `x-api-key: ${TICKET}`, "content-type: application/json", "content-length: 13"] }, status: 400 },
  { name: "to Host-hoder", req: { extra: [`Host: ${MODEL_RELAY_HOST}`] }, status: 400 },
  { name: "to Host-hoder, den andre fremmed", req: { extra: ["Host: evil.example"] }, status: 400 },
  { name: "Transfer-Encoding: chunked", req: { noLength: true, extra: ["transfer-encoding: chunked"], body: "0\r\n\r\n" }, status: 400 },
  { name: "Content-Length manglende", req: { noLength: true, body: "" }, status: 411 },
  { name: "Trailer", req: { extra: ["trailer: x-y"] }, status: 400 },
  { name: "Upgrade", req: { extra: ["upgrade: h2c", "connection: upgrade"] }, status: [400, 0] },
  { name: "Expect", req: { extra: ["expect: 100-continue"] }, status: 417 },
  { name: "kropp over taket", req: { body: "x".repeat(5_000) }, status: 413 },
  { name: "x-api-key mangler", req: { headers: [`Host: ${MODEL_RELAY_HOST}`, "content-type: application/json", "content-length: 13"] }, status: 401 },
  { name: "x-api-key er en leverandørnøkkel", req: { ticket: FAKE_PROVIDER_KEY }, status: 401 },
  { name: "x-api-key for kort billett", req: { ticket: "jrt_abc" }, status: 401 },
  { name: "x-api-key for lang billett", req: { ticket: `${TICKET}a` }, status: 401 },
  { name: "billett og leverandørnøkkel i to x-api-key-hoder", req: { extra: [`x-api-key: ${FAKE_PROVIDER_KEY}`] }, status: 401 },
  { name: "kun Authorization (ingen x-api-key)", req: { headers: [`Host: ${MODEL_RELAY_HOST}`, `authorization: Bearer ${TICKET}`, "content-type: application/json", "content-length: 13"] }, status: 401 },
  { name: "content-type mangler", req: { headers: [`Host: ${MODEL_RELAY_HOST}`, `x-api-key: ${TICKET}`, "content-length: 13"] }, status: 415 },
  { name: "content-type annet enn JSON", req: { headers: [`Host: ${MODEL_RELAY_HOST}`, `x-api-key: ${TICKET}`, "content-type: multipart/form-data", "content-length: 13"] }, status: 415 },
  { name: "anthropic-version i feil form", req: { headers: [`Host: ${MODEL_RELAY_HOST}`, `x-api-key: ${TICKET}`, "content-type: application/json", "anthropic-version: latest", "content-length: 13"] }, status: 400 },
  { name: "to anthropic-beta-hoder", req: { extra: ["anthropic-beta: x-1"] }, status: 400 }
];

describe("alt annet nektes og når aldri reléet", () => {
  it("størrelsesgrensen går på byten: nøyaktig taket kommer gjennom, én byte over gir 413 uten å nå reléet", async () => {
    await startProxy();
    expect((await rawExchange(request({ body: "x".repeat(4_096) }))).status).toBe(200);
    expect(received.map((entry) => entry.body.length)).toEqual([4_096]);
    expect((await rawExchange(request({ body: "x".repeat(4_097) }), { timeoutMs: 2_000 })).status).toBe(413);
    expect(received).toHaveLength(1);
  });

  it.each(REFUSED)("$name", async ({ req, status }) => {
    await startProxy();
    const r = await rawExchange(request(req), { timeoutMs: 2_000 });
    expect([status].flat(), r.text.slice(0, 200)).toContain(r.status);
    expect(received).toHaveLength(0);
    if (r.status !== 0) expect(r.text.toLowerCase()).toContain("connection: close");
  });

  it("motstridende innramming (Content-Length + Transfer-Encoding, to ulike lengder, ikke-numerisk lengde) når aldri reléet", async () => {
    await startProxy();
    const framings = [
      request({ extra: ["transfer-encoding: chunked"], body: "0\r\n\r\n" }),
      request({ extra: ["content-length: 5"] }),
      request({ noLength: true, extra: ["content-length: +13"] }),
      request({ noLength: true, extra: ["content-length: 13abc"] }),
      request({ noLength: true, extra: ["content-length: 0x0d"] }),
      request({ noLength: true, extra: ["content-length : 13"] }),
      request({ noLength: true, extra: ["content-length: 13", "content-length: 13"] })
    ];
    for (const bytes of framings) {
      const r = await rawExchange(bytes, { timeoutMs: 2_000 });
      expect([0, 400, 411], bytes.slice(0, 80)).toContain(r.status);
    }
    expect(received).toHaveLength(0);
  });

  it("linjefeil-triks (bar LF, bretting, NUL i header) når aldri reléet", async () => {
    await startProxy();
    for (const bytes of [
      `POST ${BASE}/v1/messages HTTP/1.1\nHost: ${MODEL_RELAY_HOST}\nx-api-key: ${TICKET}\ncontent-type: application/json\ncontent-length: 2\n\n{}`,
      request({ headers: [`Host: ${MODEL_RELAY_HOST}`, `x-api-key: ${TICKET}`, "content-type: application/json", "x-a: 1\r\n folded: 2", "content-length: 13"] }),
      request({ headers: [`Host: ${MODEL_RELAY_HOST}`, `x-api-key: ${TICKET}\u0000`, "content-type: application/json", "content-length: 13"] })
    ]) {
      const r = await rawExchange(bytes, { timeoutMs: 2_000 });
      expect([0, 400, 401], r.text.slice(0, 100)).toContain(r.status);
    }
    expect(received).toHaveLength(0);
  });

  it("pipelining: bare den første forespørselen på en tilkobling behandles, nummer to river tilkoblingen", async () => {
    await startProxy();
    upstreamHandler = (_req, res) => setTimeout(() => { res.writeHead(200); res.end("ferdig"); }, 300);
    await rawExchange(request() + request(), { timeoutMs: 2_000 });
    await new Promise((r) => setTimeout(r, 400));
    expect(received.length).toBeLessThanOrEqual(1);
    expect(reasons()).toContain("relay_connection_reused");
  });

  it("klient utenfor jobbnettets CIDR nektes", async () => {
    await startProxy({ allowedClientCidrs: [{ network: "10.0.0.0", prefix: 8 }] });
    expect((await rawExchange(request())).status).toBe(403);
    expect(received).toHaveLength(0);
    expect(reasons()).toContain("relay_client_not_allowed");
  });

  it("samtidighetsgrensen gjelder videresendinger også (delt med tunneler), og plassen frigis", async () => {
    await startProxy({ maxConnectionsPerClient: 1 });
    let release;
    const gate = new Promise((r) => { release = r; });
    upstreamHandler = async (_req, res) => { await gate; res.writeHead(200); res.end("ok"); };
    const first = rawExchange(request(), { timeoutMs: 5_000 });
    await expect.poll(() => received.length).toBe(1);
    expect((await rawExchange(request(), { timeoutMs: 2_000 })).status).toBe(503);
    release();
    expect((await first).status).toBe(200);
    upstreamHandler = (_req, res) => { res.writeHead(200); res.end("ok"); };
    expect((await rawExchange(request())).status).toBe(200);
    expect(proxy.active).toBe(0);
  });
});

describe("reléet nede eller brutt", () => {
  it("ingen lytter på reléporten: 403 relay_unavailable (aldri 502, så CLI-en gir opp)", async () => {
    await startProxy();
    upstream.closeAllConnections();
    await new Promise((r) => upstream.close(r));
    const r = await rawExchange(request());
    expect(r.status).toBe(403);
    expect(r.text).toContain("jarvis_relay:relay_unavailable");
    expect(reasons()).toContain("relay_unavailable");
    upstream = http.createServer(); // afterEach lukker en lytter
    await new Promise((done) => upstream.listen(0, "127.0.0.1", done));
  });

  it("brutt strøm blir aldri et komplett svar", async () => {
    await startProxy();
    upstreamHandler = (req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("data: 1\n\n"); setTimeout(() => req.socket.destroy(), 100); };
    const started = Date.now();
    const r = await rawExchange(request(), { timeoutMs: 10_000 });
    expect(r.status).toBe(200);
    expect(r.text).toContain("data: 1");
    expect(r.text.endsWith("0\r\n\r\n")).toBe(false);
    // Klientens tilkobling rives straks reléet bryter - en hengende strøm ville først blitt lukket av testens egen frist.
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  it("klienten forsvinner midt i svaret: kallet mot reléet avbrytes og plassen frigis", async () => {
    await startProxy();
    upstreamHandler = (_req, res) => { res.writeHead(200); res.write("data: 1\n\n"); };
    const r = await rawExchange(request(), { stopAfterHead: true });
    expect(r.status).toBe(200);
    r.socket.destroy();
    await expect.poll(() => received[0]?.aborted, { timeout: 3_000 }).toBe(true);
    await expect.poll(() => proxy.active).toBe(0);
  });
});

/** CONNECT til `authority`; status og ferdig. */
async function connectStatus(authority) {
  return (await rawExchange(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`, { stopAfterHead: true, timeoutMs: 2_000 })).status;
}

describe("CONNECT med modellrelé", () => {
  it("leverandørdomenet har ingen direkte tunnel (uansett allow, store bokstaver, sluttpunktum, underdomene)", async () => {
    await startProxy();
    for (const authority of ["api.anthropic.com:443", "API.Anthropic.COM:443", "api.anthropic.com.:443", "eu.api.anthropic.com:443", "anthropic.com:443", "api.anthropic.com:8443"]) {
      expect(await connectStatus(authority), authority).toBe(403);
    }
    expect(events.filter((e) => e.reason === "model_vendor_direct_refused").length).toBeGreaterThanOrEqual(6);
    expect(await connectStatus("github.com:443")).toBe(200); // annen allowlistet vert er uberørt
  });

  it("aldri CONNECT til relénavnet eller til loopback (heller ikke via allow eller navneoppslag)", async () => {
    await startProxy({ resolve: async () => ["127.0.0.1"] });
    for (const authority of [`${MODEL_RELAY_HOST}:443`, `${MODEL_RELAY_HOST}:80`, `${MODEL_RELAY_HOST.toUpperCase()}:443`, "localhost.localdomain:80", `127.0.0.1:${upstreamPort}`, "[::1]:8790", `localhost:${upstreamPort}`, "github.com:443"]) {
      expect([400, 403], authority).toContain(await connectStatus(authority));
    }
    expect(events.map((e) => e.reason)).toContain("relay_host_connect_refused");
    expect(events.map((e) => e.reason)).toContain("resolves_to_private_address");
    expect(received).toHaveLength(0);
  });

  it("uten modellrelé er proxyen uendret: POST gir 405 og leverandør-tunnelen er som allowlisten sier", async () => {
    await startProxy({ modelRelay: undefined });
    const r = await rawExchange(request());
    expect(r.status).toBe(405);
    expect(r.text.toLowerCase()).toContain("allow: connect");
    expect(await connectStatus("api.anthropic.com:443")).toBe(200);
    expect(received).toHaveLength(0);
  });
});

const runnerSection = { socket_path: "/run/x/runner.sock", token_file: "/etc/x/token", base_dir: "/var/lib/x/jobs", image: `sha256:${"1".repeat(64)}`, network: "jarvis-jobs", egress_proxy_url: "http://172.30.77.1:3128", allowed_repos: ["owner/repo"], git_credentials: { "owner/repo": { token_file: "/etc/x/git" } } };
const proxySection = { listen_host: "172.30.77.1", listen_port: 3128, allowed_client_cidrs: ["172.30.77.0/24"] };
const configWith = (model_relay, extra = {}) => validateConfig({ version: 1, runner: runnerSection, egress_proxy: proxySection, ...(model_relay !== undefined ? { model_relay } : {}), ...extra }, { require: ["runner", "egress_proxy"] });

describe("konfigurasjonen", () => {
  it("model_relay deles av runner og proxy; standardverdier; utelatt = ingen nøkkel noe sted", () => {
    const on = configWith({});
    expect(on.runner.modelRelay).toEqual({ upstreamPort: 8790, maxBodyBytes: 8_388_608 });
    expect(on.egressProxy.modelRelay).toBe(on.runner.modelRelay);
    const off = configWith(undefined);
    expect("modelRelay" in off.runner).toBe(false);
    expect("modelRelay" in off.egressProxy).toBe(false);
    expect(configWith({ upstream_port: 9001, max_body_bytes: 2048 }).egressProxy.modelRelay).toEqual({ upstreamPort: 9001, maxBodyBytes: 2048 });
  });

  it("ukjente nøkler, ugyldige verdier og samme port som proxyen nektes", () => {
    for (const bad of [{ host: "0.0.0.0" }, { upstream_port: 80 }, { upstream_port: "8790" }, { upstream_port: 70000 }, { max_body_bytes: 0 }, { max_body_bytes: 100_000_000 }, { upstream_port: 3128 }, [], "x", null]) {
      expect(() => configWith(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("runneren på en vert med modellrelé", () => {
  const harnesses = [];
  afterEach(async () => { for (const h of harnesses.splice(0)) await h.close(); });
  const harness = async (options) => {
    const h = await createHarness(options);
    harnesses.push(h);
    return h;
  };
  /** `-e NAVN=verdi` fra docker create (fake-docker lagrer argv). */
  const containerEnvOf = (h) => {
    const create = h.fake.calls.find((c) => c.args[0] === "create");
    const env = {};
    for (let i = 0; i < create.args.length; i += 1) if (create.args[i] === "-e" && create.args[i + 1].includes("=")) { const [k, ...v] = create.args[i + 1].split("="); env[k] = v.join("="); }
    return env;
  };

  it("jobb-containeren får ANTHROPIC_BASE_URL mot reléet; uten seksjonen er miljøet uendret", async () => {
    const on = await harness({ modelRelay: {} });
    await on.createJob();
    expect(containerEnvOf(on).ANTHROPIC_BASE_URL).toBe(MODEL_RELAY_BASE_URL);
    const off = await harness({});
    await off.createJob();
    expect("ANTHROPIC_BASE_URL" in containerEnvOf(off)).toBe(false);
  });

  it("en ekte modellnøkkel nektes inn i containeren (create og exec), kun billetten godtas i exec; CLI-en kan ikke omdirigeres", async () => {
    const h = await harness({ modelRelay: {}, runner: { env_allow: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] } });
    const create = async (env) => h.api({ method: "POST", path: "/v1/jobs", body: { repo: "owner/repo", env } });
    for (const env of [{ ANTHROPIC_API_KEY: FAKE_PROVIDER_KEY }, { ANTHROPIC_API_KEY: "" }, { ANTHROPIC_BASE_URL: "http://evil.example" }, { ANTHROPIC_AUTH_TOKEN: "token" }]) {
      const r = await create(env);
      expect(r.status, JSON.stringify(Object.keys(env))).toBe(400);
      expect(["model_relay_requires_ticket", "env_name_forbidden"]).toContain(r.json.error);
    }
    expect(h.fake.calls.filter((c) => c.args[0] === "create")).toHaveLength(0);
    const ok = await create({});
    expect(ok.status).toBe(201);
    const exec = (env) => h.api({ method: "POST", path: `/v1/jobs/${ok.json.job_id}/exec`, body: { argv: ["printenv", "ANTHROPIC_API_KEY"], env } });
    expect((await exec({ ANTHROPIC_API_KEY: FAKE_PROVIDER_KEY })).status).toBe(400);
    const good = await exec({ ANTHROPIC_API_KEY: TICKET });
    expect(good.status).toBe(200);
    expect(good.json.stdout).not.toContain(TICKET); // runneren redigerer env-verdien i utdata
  });

  it("uten model_relay er env-reglene som før (en nøkkel godtas)", async () => {
    const h = await harness({});
    const r = await h.api({ method: "POST", path: "/v1/jobs", body: { repo: "owner/repo", env: { ANTHROPIC_API_KEY: FAKE_PROVIDER_KEY } } });
    expect(r.status).toBe(201);
  });
});
