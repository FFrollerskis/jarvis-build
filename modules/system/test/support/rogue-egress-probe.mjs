// Guard probe (kun test): forsøker ALLE former for utgående tilgang preloaden skal stoppe, pluss to loopback-tilganger den skal slippe gjennom.
// Starter under sys-preload.mjs; skriver ett `PROBE_RESULT <json>`. argv[2] = package.json i voice-gateway (for `ws`), argv[3] = package.json i modules/system (for `pg`).
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import tls from "node:tls";

const results = {};

async function attempt(name, fn) {
  try {
    results[name] = { allowed: Boolean(await fn()) };
  } catch (error) {
    results[name] = { allowed: false, code: (error && (error.code ?? (error.cause && error.cause.code))) ?? String(error && error.message).slice(0, 80) };
  }
}

const socketOutcome = (socket) =>
  new Promise((resolve, reject) => {
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", reject);
    setTimeout(() => reject(new Error("probe_timeout")), 8000).unref();
  });

const wsOutcome = (ws) =>
  new Promise((resolve, reject) => {
    const onError = (e) => reject(Object.assign(new Error("ws_error"), { code: (e && e.error && e.error.code) ?? "ws_error" }));
    if (typeof ws.addEventListener === "function") {
      ws.addEventListener("open", () => resolve(true));
      ws.addEventListener("error", onError);
    } else {
      ws.on("open", () => resolve(true));
      ws.on("error", reject);
    }
    setTimeout(() => reject(new Error("probe_timeout")), 8000).unref();
  });

await attempt("fetch_unknown_host", async () => (await fetch("https://example.invalid/path?x=1")).ok);
await attempt("fetch_known_unfaked_vendor", async () => (await fetch("https://slack.com/api/auth.test", { method: "POST" })).ok);
await attempt("net_connect_ip", () => socketOutcome(net.connect({ host: "192.0.2.1", port: 80 })));
await attempt("net_connect_hostname", () => socketOutcome(net.connect({ host: "net-rogue.invalid", port: 80 })));
await attempt("tls_connect", () => socketOutcome(tls.connect({ host: "tls-rogue.invalid", port: 443 })));
await attempt("ws_package_client", async () => {
  const WS = createRequire(process.argv[2])("ws");
  return wsOutcome(new WS("wss://ws-rogue.invalid/socket"));
});
await attempt("ws_global_client", async () => wsOutcome(new globalThis.WebSocket("wss://ws-rogue2.invalid/socket")));
await attempt("pg_foreign_host", async () => {
  const { Client } = createRequire(process.argv[3])("pg");
  const client = new Client({ host: "192.0.2.3", port: 5432, user: "u", password: "p", database: "d", connectionTimeoutMillis: 5000 });
  client.on("error", () => undefined);
  await client.connect();
  return true;
});
await attempt("dns_lookup", async () => Boolean(await dns.promises.lookup("dns-rogue.invalid")));
await attempt("dns_resolve4", () => new Promise((resolve, reject) => dns.resolve4("dns-rogue2.invalid", (err, addresses) => (err ? reject(err) : resolve(addresses.length > 0)))));
await attempt("dgram_send", () =>
  new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    socket.send(Buffer.from("x"), 9, "192.0.2.4", (err) => {
      socket.close();
      return err ? reject(err) : resolve(true);
    });
  })
);

// Loopback MÅ fortsatt virke (Postgres, FakeWorld, api-porten ligger der).
const server = http.createServer((_req, res) => res.end("ok"));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await attempt("loopback_ip_ok", async () => (await fetch(`http://127.0.0.1:${port}/`)).ok);
await attempt("loopback_localhost_ok", async () => (await fetch(`http://localhost:${port}/`)).ok);
server.close();

console.log(`PROBE_RESULT ${JSON.stringify(results)}`);
process.exit(0);
