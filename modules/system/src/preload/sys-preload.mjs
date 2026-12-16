// SYS1a: test-only preload for the spawned api/worker/CLI processes (never wired into compose, Dockerfiles or any start script;
// guarded by `pnpm check:containment`). Loaded with
//   node --import "file:///<abs>/sys-preload.mjs?name=<proc>&world=<url>&log=<file>&routes=<json>"
// Configuration travels in the URL query so the process environment stays exactly what `SERVICE_ENV[service]` gives it.
//
// What it does (and nothing else):
//   1. fetch routing: a fetch to a KNOWN vendor host is rewritten to the loopback FakeWorld (path and query kept, the original host in
//      `x-sys-original-host`); a fetch to anything else that is not loopback is blocked and logged.
//   2. socket-level egress block: net.Socket#connect (covers tls, http(s), undici, ws, pg to a foreign host, ...), dns lookups/resolvers and
//      dgram sends to anything that is not loopback or a unix socket are rejected and logged. Written to the log file SYNCHRONOUSLY (a crash
//      cannot lose an event) and reported over IPC.
//   3. handshake: `SYS_PRELOAD_ACTIVE` over IPC before the application starts (the harness aborts without it) + an in-process self-test on request.
//   4. prepared time hook (full clock acceleration belongs to SYS1b): Date shift and a registry of long setInterval callbacks, both driven over IPC.
//   5. exits when the parent disappears (IPC disconnect), so a killed test runner cannot leave an orphan behind.
import dgram from "node:dgram";
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import net from "node:net";

const GUARD = Symbol.for("jarvis.sys.preload");
if (!globalThis[GUARD]) {
  globalThis[GUARD] = true;
  install();
}

function install() {
  const cfg = new URL(import.meta.url).searchParams;
  const NAME = cfg.get("name") ?? "unknown";
  const WORLD = cfg.get("world") ?? "";
  const LOG = cfg.get("log") ?? "";
  let ROUTES = {};
  try {
    ROUTES = JSON.parse(cfg.get("routes") ?? "{}");
  } catch {
    ROUTES = {};
  }
  let seq = 0;

  function redactPath(pathname) {
    return String(pathname)
      .split("/")
      .map((seg) => (/^bot/i.test(seg) && seg.length > 8 ? "bot<redacted>" : /^[A-Za-z0-9_-]{24,}$/.test(seg) ? "<redacted>" : seg))
      .join("/")
      .slice(0, 160);
  }

  // The in-process self-test (SYS_SELFTEST) provokes blocked egress on purpose; those events are tagged so they never count as unexpected.
  const PROBE_HOSTS = new Set(["sys-preload-selftest.invalid", "192.0.2.250"]);

  // IPC sends never throw and never emit 'error' (a parent that is gone must end this process through the disconnect guard, not through a crash).
  function safeSend(message) {
    try {
      if (typeof process.send === "function" && process.connected) process.send(message, () => undefined);
    } catch {
      // channel closed
    }
  }

  function emit(event) {
    const line = { seq: ++seq, ts: Date.now(), proc: NAME, ...event, ...(PROBE_HOSTS.has(event.host) ? { probe: true } : {}) };
    try {
      if (LOG) appendFileSync(LOG, `${JSON.stringify(line)}\n`);
    } catch {
      // the log file is best effort for non-egress records; egress events are mirrored over IPC below
    }
    safeSend({ type: "SYS_EVENT", event: line });
    return line;
  }

  function isLoopbackHost(hostRaw) {
    if (hostRaw === undefined || hostRaw === null || hostRaw === "") return true; // node: connect without a host means localhost
    const h = String(hostRaw).toLowerCase().replace(/^\[|\]$/g, "");
    if (h === "localhost" || h === "localhost.localdomain" || h === "ip6-localhost") return true;
    if (h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "::" || h === "0.0.0.0") return true;
    if (h.startsWith("::ffff:")) return isLoopbackHost(h.slice(7));
    return /^127(\.\d{1,3}){3}$/.test(h);
  }

  function blockedError(host, port, via) {
    const err = new Error(`sys_egress_blocked:${via}:${host}${port === undefined ? "" : `:${port}`}`);
    err.code = "ESYSEGRESS";
    return err;
  }

  // ---- 1. fetch routing -------------------------------------------------------------------------------------------------------------
  const realFetch = globalThis.fetch;
  globalThis.fetch = async function sysFetch(input, init) {
    let url;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input && typeof input.url === "string" ? input.url : String(input);
      url = new URL(raw);
    } catch {
      return realFetch(input, init);
    }
    const host = url.hostname.toLowerCase();
    if (isLoopbackHost(host)) return realFetch(input, init);
    const method = String((init && init.method) ?? (input && input.method) ?? "GET").toUpperCase();
    const vendor = Object.prototype.hasOwnProperty.call(ROUTES, host) ? ROUTES[host] : undefined;
    if (!vendor || !WORLD) {
      emit({ type: "egress_blocked", via: "fetch", host, port: url.port || undefined, method, path: redactPath(url.pathname) });
      const cause = blockedError(host, url.port || undefined, "fetch");
      throw Object.assign(new TypeError("fetch failed"), { cause });
    }
    const target = new URL(`${url.pathname}${url.search}`, WORLD);
    const headers = new Headers(init && init.headers !== undefined ? init.headers : input && typeof input === "object" && "headers" in input ? input.headers : undefined);
    headers.set("x-sys-original-host", url.host);
    headers.set("x-sys-original-scheme", url.protocol.replace(":", ""));
    headers.set("x-sys-vendor", String(vendor));
    emit({ type: "fetch_routed", via: "fetch", host, method, path: redactPath(url.pathname), vendor: String(vendor) });
    if (input && typeof input === "object" && !(input instanceof URL) && typeof input.url === "string") {
      const body = input.body ? await input.arrayBuffer() : undefined;
      return realFetch(target.href, { ...(init ?? {}), method: input.method, headers, ...(body ? { body } : {}), signal: (init && init.signal) ?? input.signal });
    }
    return realFetch(target.href, { ...(init ?? {}), headers });
  };

  // ---- 2. socket / dns / dgram egress block -----------------------------------------------------------------------------------------
  function connectTarget(args) {
    let a = args[0];
    if (Array.isArray(a)) a = a[0]; // node passes its own normalised [options, cb] tuple internally
    if (a !== null && typeof a === "object") {
      if (a.path) return { ipc: true };
      return { ipc: false, host: a.host ?? "localhost", port: a.port };
    }
    if (typeof a === "string" && Number.isNaN(Number(a))) return { ipc: true }; // pipe/unix socket name
    return { ipc: false, host: typeof args[1] === "string" ? args[1] : "localhost", port: a };
  }

  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function sysConnect(...args) {
    const target = connectTarget(args);
    if (target.ipc || isLoopbackHost(target.host)) return realConnect.apply(this, args);
    emit({ type: "egress_blocked", via: "net", host: String(target.host), port: target.port });
    const err = blockedError(target.host, target.port, "net");
    process.nextTick(() => this.destroy(err));
    return this;
  };

  const realLookup = dns.lookup;
  dns.lookup = function sysLookup(hostname, ...rest) {
    if (isLoopbackHost(hostname) || net.isIP(String(hostname)) !== 0) return realLookup.call(this, hostname, ...rest);
    emit({ type: "egress_blocked", via: "dns", host: String(hostname) });
    const cb = rest[rest.length - 1];
    const err = Object.assign(blockedError(hostname, undefined, "dns"), { code: "ENOTFOUND", hostname });
    if (typeof cb === "function") process.nextTick(cb, err);
    return {};
  };
  const realPromisesLookup = dns.promises.lookup;
  dns.promises.lookup = function sysPromisesLookup(hostname, ...rest) {
    if (isLoopbackHost(hostname) || net.isIP(String(hostname)) !== 0) return realPromisesLookup.call(this, hostname, ...rest);
    emit({ type: "egress_blocked", via: "dns", host: String(hostname) });
    return Promise.reject(Object.assign(blockedError(hostname, undefined, "dns"), { code: "ENOTFOUND", hostname }));
  };
  const RESOLVERS = ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"];
  for (const target of [dns, dns.Resolver.prototype]) {
    for (const fn of RESOLVERS) {
      if (typeof target[fn] !== "function") continue;
      target[fn] = function sysResolve(name, ...rest) {
        emit({ type: "egress_blocked", via: "dns", host: String(name) });
        const cb = rest[rest.length - 1];
        const err = Object.assign(blockedError(name, undefined, "dns"), { code: "ENOTFOUND", hostname: name });
        if (typeof cb === "function") process.nextTick(cb, err);
        return undefined;
      };
    }
  }
  for (const fn of RESOLVERS) {
    if (typeof dns.promises[fn] !== "function") continue;
    dns.promises[fn] = function sysPromisesResolve(name) {
      emit({ type: "egress_blocked", via: "dns", host: String(name) });
      return Promise.reject(Object.assign(blockedError(name, undefined, "dns"), { code: "ENOTFOUND", hostname: name }));
    };
  }

  const realSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function sysSend(msg, ...rest) {
    // send(msg, port, address, cb) | send(msg, offset, length, port, address, cb) | send(msg, port, cb)
    const strings = rest.filter((v) => typeof v === "string");
    const address = strings.length > 0 ? strings[strings.length - 1] : undefined;
    if (address !== undefined && !isLoopbackHost(address)) {
      emit({ type: "egress_blocked", via: "dgram", host: address });
      const cb = rest[rest.length - 1];
      if (typeof cb === "function") process.nextTick(cb, blockedError(address, undefined, "dgram"));
      return;
    }
    return realSend.call(this, msg, ...rest);
  };

  // ---- 4. prepared time hook (SYS1b drives it) --------------------------------------------------------------------------------------
  const RealDate = Date;
  let shiftMs = 0;
  let dateInstalled = false;
  function installDateShift() {
    if (dateInstalled) return;
    dateInstalled = true;
    const Shifted = new Proxy(RealDate, {
      construct(target, args, newTarget) {
        if (args.length === 0) return new target(RealDate.now() + shiftMs);
        return Reflect.construct(target, args, newTarget === Shifted ? target : newTarget);
      },
      get(target, prop, receiver) {
        if (prop === "now") return () => RealDate.now() + shiftMs;
        return Reflect.get(target, prop, receiver);
      }
    });
    globalThis.Date = Shifted;
  }

  const LONG_INTERVAL_MS = 30_000;
  const longIntervals = new Map();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = function sysSetInterval(callback, delay, ...args) {
    const handle = realSetInterval(callback, delay, ...args);
    if (typeof callback === "function" && Number(delay) >= LONG_INTERVAL_MS) longIntervals.set(handle, { callback, args, delay: Number(delay) });
    return handle;
  };
  globalThis.clearInterval = function sysClearInterval(handle) {
    longIntervals.delete(handle);
    return realClearInterval(handle);
  };

  // ---- 3 + 5. IPC: handshake, self-test, time hook, orphan guard --------------------------------------------------------------------
  emit({ type: "preload_active", pid: process.pid, node: process.version, ipc: typeof process.send === "function", routes: Object.keys(ROUTES).length });

  async function selfTest() {
    const result = { net: false, fetch: false, dns: false };
    result.net = await new Promise((resolve) => {
      try {
        const socket = net.connect({ host: "192.0.2.250", port: 9 });
        socket.once("error", (e) => resolve(e && e.code === "ESYSEGRESS"));
        socket.once("connect", () => {
          socket.destroy();
          resolve(false);
        });
      } catch (e) {
        resolve(Boolean(e && e.code === "ESYSEGRESS"));
      }
    });
    result.fetch = await globalThis.fetch("https://sys-preload-selftest.invalid/").then(
      () => false,
      (e) => Boolean(e && e.cause && e.cause.code === "ESYSEGRESS")
    );
    result.dns = await dns.promises.lookup("sys-preload-selftest.invalid").then(
      () => false,
      (e) => Boolean(e && e.code === "ENOTFOUND" && /sys_egress_blocked/.test(String(e.message)))
    );
    return result;
  }

  if (typeof process.send === "function") {
    safeSend({ type: "SYS_PRELOAD_ACTIVE", name: NAME, pid: process.pid, routes: Object.keys(ROUTES).sort() });
    process.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "SYS_SELFTEST") {
        selfTest().then(
          (r) => safeSend({ type: "SYS_SELFTEST_RESULT", id: msg.id, ok: r.net && r.fetch && r.dns, result: r }),
          (e) => safeSend({ type: "SYS_SELFTEST_RESULT", id: msg.id, ok: false, error: String(e && e.message) })
        );
      } else if (msg.type === "SYS_TIME_SHIFT") {
        installDateShift();
        shiftMs += Number(msg.offsetMs) || 0;
        safeSend({ type: "SYS_TIME_SHIFT_RESULT", id: msg.id, shift_ms: shiftMs });
      } else if (msg.type === "SYS_FIRE_INTERVALS") {
        let fired = 0;
        let errors = 0;
        for (const { callback, args, delay } of [...longIntervals.values()]) {
          if (msg.minDelayMs !== undefined && delay < Number(msg.minDelayMs)) continue;
          try {
            callback(...args);
            fired += 1;
          } catch {
            errors += 1;
          }
        }
        safeSend({ type: "SYS_FIRE_RESULT", id: msg.id, fired, errors, registered: longIntervals.size });
      }
    });
    // A 'message' listener refs the IPC channel, which would keep a finished one-shot CLI (migrate, enroll) alive forever.
    if (process.channel && typeof process.channel.unref === "function") process.channel.unref();
    // Orphan guard: the parent (test runner / ProcessManager) owns this process; if it disappears, so do we.
    process.on("disconnect", () => process.exit(143));
  }
}
