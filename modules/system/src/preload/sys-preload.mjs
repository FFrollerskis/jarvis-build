// SYS1a: test-only preload for the spawned api/worker/CLI processes (never wired into compose, Dockerfiles or any start script;
// guarded by `pnpm check:containment`). Loaded with
//   node --import "file:///<abs>/sys-preload.mjs?name=<proc>&world=<url>&log=<file>&routes=<json>&unix=<dir>&spawnAllow=<json>"
// Configuration travels in the URL query so the process environment stays exactly what `SERVICE_ENV[service]` gives it.
//
// What it does (and nothing else):
//   1. fetch routing: a fetch to a KNOWN vendor host is rewritten to the loopback FakeWorld (path and query kept, the original host in
//      `x-sys-original-host`); a fetch to anything else that is not loopback is blocked and logged.
//   2. egress block at PROCESS level (not an OS sandbox: see docs/runbooks/SYSTEM_FLOWS.md §7). Every vector below is rejected with the error
//      code ESYSEGRESS AND written to the egress log; each one has its own row in test/guard/egress-matrix.guard.test.ts:
//        - net.Socket#connect (covers tls, http(s), http2, undici, ws, pg to a foreign host, ...) to anything that is not loopback; a custom
//          `lookup` option on a host NAME counts as external (it can resolve anywhere); unix sockets only under the harness root (`unix`);
//        - dns lookups/resolvers (callback, promises, Resolver and promises.Resolver instances, lookupService) and dgram send/connect;
//        - starting any process (child_process spawn/exec/execFile/fork and the *Sync variants), worker threads with `eval`/data: code
//          (file workers always get this preload through a forced execArgv), and the native bindings that bypass all of the above
//          (`process.binding('tcp_wrap' | 'udp_wrap' | 'cares_wrap' | 'pipe_wrap' | 'tls_wrap' | 'process_wrap' | 'spawn_sync')`);
//        - net.Server#listen on a missing/unspecified host is rewritten to 127.0.0.1 (the test api must not be reachable from the LAN); an
//          explicit non-loopback host is blocked.
//      Every event is written to the log file SYNCHRONOUSLY (a crash cannot lose one) and reported over IPC (two independent channels).
//   3. handshake: `SYS_PRELOAD_ACTIVE` (with the list of installed hooks) over IPC before the application starts (the harness aborts without
//      it) + an in-process self-test on request that provokes every vector and checks BOTH the rejection and the log entry.
//   4. prepared time hook (full clock acceleration belongs to SYS1b): Date shift and a registry of long setInterval callbacks, both driven over IPC.
//   5. exits when the parent disappears (IPC disconnect), so a killed test runner cannot leave an orphan behind.
import cp from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { appendFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename, resolve as resolvePath, sep } from "node:path";
import wt from "node:worker_threads";
import inspector from "node:inspector";
import inspectorPromises from "node:inspector/promises";
import { connectTarget, isLoopbackHost, isUnspecifiedHost, planDgramBind, snapshotConnectArgs, snapshotOptions } from "./classify.mjs";

const GUARD = Symbol.for("jarvis.sys.preload");
if (!globalThis[GUARD]) {
  globalThis[GUARD] = true;
  install();
}

function install() {
  const cfg = new URL(import.meta.url).searchParams;
  // A worker thread loads this preload again (forced execArgv) with its own sequence counter: its events need their own proc name.
  const NAME = `${cfg.get("name") ?? "unknown"}${wt.isMainThread ? "" : `#t${wt.threadId}`}`;
  const WORLD = cfg.get("world") ?? "";
  const LOG = cfg.get("log") ?? "";
  let ROUTES = {};
  try {
    ROUTES = JSON.parse(cfg.get("routes") ?? "{}");
  } catch {
    ROUTES = {};
  }
  let SPAWN_ALLOW = new Set();
  try {
    const parsed = JSON.parse(cfg.get("spawnAllow") ?? "[]");
    if (Array.isArray(parsed)) SPAWN_ALLOW = new Set(parsed.filter((v) => typeof v === "string"));
  } catch {
    SPAWN_ALLOW = new Set();
  }
  const HOOKS = [];
  let seq = 0;

  // Unix sockets: only paths under the harness root (the dir every test file owns). Anything else (docker.sock, host-runner sockets, abstract
  // sockets, symlinks that lead out of the root) is egress. No `unix` parameter means no unix socket at all.
  const UNIX_ROOT = (() => {
    const raw = cfg.get("unix") ?? "";
    if (raw === "") return "";
    try {
      return realpathSync(resolvePath(raw));
    } catch {
      return resolvePath(raw);
    }
  })();

  function redactPath(pathname) {
    return String(pathname)
      .split("/")
      .map((seg) => (/^bot/i.test(seg) && seg.length > 8 ? "bot<redacted>" : /^[A-Za-z0-9_-]{24,}$/.test(seg) ? "<redacted>" : seg))
      .join("/")
      .slice(0, 160);
  }

  // The self-test provokes blocked egress on purpose. Events emitted while one of its probe calls is running (always synchronously inside the
  // patched function) carry `probe: true` and never count as unexpected. The flag is only ever true inside `asProbe`, so a real attempt made by
  // application code can never be hidden by it.
  let probing = false;
  function asProbe(fn) {
    probing = true;
    try {
      return fn();
    } finally {
      probing = false;
    }
  }

  // IPC sends never throw and never emit 'error' (a parent that is gone must end this process through the disconnect guard, not through a crash).
  function safeSend(message) {
    try {
      if (typeof process.send === "function" && process.connected) process.send(message, () => undefined);
    } catch {
      // channel closed
    }
  }

  function emit(event) {
    const line = { seq: ++seq, ts: Date.now(), proc: NAME, ...event, ...(probing ? { probe: true } : {}) };
    try {
      if (LOG) appendFileSync(LOG, `${JSON.stringify(line)}\n`);
    } catch {
      // the log file is best effort for non-egress records; egress events are mirrored over IPC below
    }
    safeSend({ type: "SYS_EVENT", event: line });
    return line;
  }

  // Host classification (`isLoopbackHost`, `isUnspecifiedHost`, `snapshotConnectArgs`, `connectTarget`, `planDgramBind`) lives in ./classify.mjs.

  function blockedError(host, port, via) {
    const err = new Error(`sys_egress_blocked:${via}:${host}${port === undefined ? "" : `:${port}`}`);
    err.code = "ESYSEGRESS";
    return err;
  }

  /** Logs the event and returns the error the caller must raise. */
  function deny(via, host, port, extra) {
    emit({ type: "egress_blocked", via, host: String(host).slice(0, 160), ...(port === undefined ? {} : { port }), ...(extra ?? {}) });
    return blockedError(String(host).slice(0, 160), port, via);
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
  HOOKS.push("fetch");

  // ---- 2a. sockets (tcp, tls, http, http2, unix) -------------------------------------------------------------------------------------
  function unixAllowed(pathRaw) {
    if (UNIX_ROOT === "") return false;
    const raw = String(pathRaw);
    if (raw === "" || raw.startsWith("\0")) return false; // empty or abstract namespace
    let real;
    try {
      real = realpathSync(resolvePath(raw));
    } catch {
      real = resolvePath(raw); // not there yet: connect() fails with ENOENT by itself, but the location is still judged
    }
    return real === UNIX_ROOT || real.startsWith(UNIX_ROOT + sep);
  }

  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function sysConnect(...rawArgs) {
    // ONE snapshot of the arguments: what is judged below is exactly what node gets (a getter or toString that answers differently the second time
    // cannot turn a judged-loopback connect into an external one).
    const args = snapshotConnectArgs(rawArgs);
    const target = connectTarget(args);
    if (target.ipc) {
      if (unixAllowed(target.path)) return realConnect.apply(this, args);
      const err = deny("unix", target.path);
      this.connecting = true; // as a real connect: http2 and undici look at it to decide whether to wait for 'connect'
      process.nextTick(() => this.destroy(err));
      return this;
    }
    // A custom `lookup` on a host NAME decides where the name resolves, whatever the name says (`localhost` -> 192.0.2.1): external.
    // IP literals never reach the lookup function, so they are judged by their address alone.
    const viaCustomLookup = target.customLookup && net.isIP(String(target.host).replace(/^\[|\]$/g, "")) === 0;
    if (isLoopbackHost(target.host) && !viaCustomLookup) return realConnect.apply(this, args);
    const err = deny("net", target.host, target.port, viaCustomLookup ? { note: "custom_lookup" } : undefined);
    this.connecting = true;
    process.nextTick(() => this.destroy(err));
    return this;
  };
  HOOKS.push("net", "unix");

  // ---- 2b. listening sockets: the test api must only be reachable from this machine ---------------------------------------------------
  const realListen = net.Server.prototype.listen;
  function toBacklog(v) {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  }
  net.Server.prototype.listen = function sysListen(...args) {
    const first = args[0];
    const cb = typeof args[args.length - 1] === "function" ? args[args.length - 1] : undefined;
    let options;
    if (first !== null && typeof first === "object") {
      options = snapshotOptions(first, ["host", "port", "path"]); // one read of every getter: what is judged is what node gets
    } else if (typeof first === "string" && Number.isNaN(Number(first))) {
      return realListen.apply(this, args); // unix socket path: not a network interface
    } else if (typeof first === "function") {
      options = { port: 0 }; // listen(cb)
    } else {
      options = { port: first, ...(typeof args[1] === "string" ? { host: args[1] } : {}) };
      const backlog = toBacklog(args[1]) ?? toBacklog(args[2]);
      if (backlog !== undefined) options.backlog = backlog;
    }
    if (options.path !== undefined || options.handle !== undefined || options.fd !== undefined) return realListen.apply(this, args);
    if (!isUnspecifiedHost(options.host) && !isLoopbackHost(options.host)) {
      const err = deny("listen", options.host, options.port);
      process.nextTick(() => this.emit("error", err));
      return this;
    }
    if (isUnspecifiedHost(options.host)) {
      // `backlog` er med i hendelsen kun når kalleren ba om en kølengde: da kan en vakt se at den kom fram (kjernen viser den bare i /proc/net/tcp).
      emit({ type: "listen_rewritten", via: "listen", host: options.host === undefined || options.host === null || options.host === "" ? "(unspecified)" : String(options.host), port: options.port, to: "127.0.0.1", ...(options.backlog === undefined ? {} : { backlog: options.backlog }) });
      options = { ...options, host: "127.0.0.1" };
    }
    return realListen.call(this, options, ...(cb ? [cb] : []));
  };
  // A listening debugger (`inspector.open(port, host)`) is a remote-execution port: refused outright, whatever the host (a local debugger session
  // through `inspector.Session` needs no listening socket). `node:inspector/promises` carries its own copy of `open`.
  for (const mod of [inspector, inspectorPromises]) {
    if (typeof mod.open !== "function") continue;
    mod.open = function sysInspectorOpen(port, host) {
      throw deny("inspector", host === undefined || host === null ? "127.0.0.1" : String(host), typeof port === "number" ? port : undefined);
    };
  }
  HOOKS.push("listen");

  // ---- 2c. dns ----------------------------------------------------------------------------------------------------------------------
  const dnsError = (name) => Object.assign(blockedError(name, undefined, "dns"), { code: "ENOTFOUND", hostname: name });
  const realLookup = dns.lookup;
  dns.lookup = function sysLookup(hostname, ...rest) {
    if (isLoopbackHost(hostname) || net.isIP(String(hostname)) !== 0) return realLookup.call(this, hostname, ...rest);
    emit({ type: "egress_blocked", via: "dns", host: String(hostname) });
    const cb = rest[rest.length - 1];
    if (typeof cb === "function") process.nextTick(cb, dnsError(hostname));
    return {};
  };
  const realPromisesLookup = dns.promises.lookup;
  dns.promises.lookup = function sysPromisesLookup(hostname, ...rest) {
    if (isLoopbackHost(hostname) || net.isIP(String(hostname)) !== 0) return realPromisesLookup.call(this, hostname, ...rest);
    emit({ type: "egress_blocked", via: "dns", host: String(hostname) });
    return Promise.reject(dnsError(hostname));
  };
  // Every resolver/reverse/lookupService function on all four surfaces (module, promises, Resolver, promises.Resolver). Found by NAME so a
  // function a newer node adds (resolveTlsa, ...) is blocked without a code change.
  const DNS_QUERY = /^(?:resolve[A-Za-z0-9]*|reverse)$/;
  function patchDnsSurface(target, promises) {
    for (const fn of Object.getOwnPropertyNames(target)) {
      if (typeof target[fn] !== "function") continue;
      if (DNS_QUERY.test(fn)) {
        target[fn] = promises
          ? function sysPromisesResolve(name) {
              emit({ type: "egress_blocked", via: "dns", host: String(name) });
              return Promise.reject(dnsError(name));
            }
          : function sysResolve(name, ...rest) {
              emit({ type: "egress_blocked", via: "dns", host: String(name) });
              const cb = rest[rest.length - 1];
              if (typeof cb === "function") process.nextTick(cb, dnsError(name));
              return undefined;
            };
      } else if (fn === "lookupService") {
        const real = target[fn];
        target[fn] = promises
          ? function sysPromisesLookupService(address, ...rest) {
              if (isLoopbackHost(address)) return real.call(this, address, ...rest);
              emit({ type: "egress_blocked", via: "dns", host: String(address) });
              return Promise.reject(dnsError(address));
            }
          : function sysLookupService(address, ...rest) {
              if (isLoopbackHost(address)) return real.call(this, address, ...rest);
              emit({ type: "egress_blocked", via: "dns", host: String(address) });
              const cb = rest[rest.length - 1];
              if (typeof cb === "function") process.nextTick(cb, dnsError(address));
              return undefined;
            };
      }
    }
  }
  patchDnsSurface(dns, false);
  patchDnsSurface(dns.Resolver.prototype, false);
  patchDnsSurface(dns.promises, true);
  patchDnsSurface(dns.promises.Resolver.prototype, true);
  HOOKS.push("dns");

  // ---- 2d. dgram --------------------------------------------------------------------------------------------------------------------
  const dgramState = (socket) => {
    const symbol = Object.getOwnPropertySymbols(socket).find((s) => s.description === "state symbol");
    return symbol === undefined ? undefined : socket[symbol];
  };
  const lookupGuarded = new WeakSet();
  /** A host NAME resolves through `handle.lookup` (default or a custom `lookup` option): refuse any answer that is not loopback. */
  function guardDgramLookup(socket) {
    if (lookupGuarded.has(socket)) return true;
    const handle = dgramState(socket)?.handle;
    if (handle === undefined || handle === null || typeof handle.lookup !== "function") return false;
    const original = handle.lookup;
    handle.lookup = function sysDgramLookup(address, callback) {
      return original.call(this, address, (error, ip, family) => {
        if (error || isLoopbackHost(ip)) return callback(error, ip, family);
        emit({ type: "egress_blocked", via: "dgram", host: String(ip), note: "resolved_from_name", name: String(address).slice(0, 160) });
        return callback(blockedError(ip, undefined, "dgram"));
      });
    };
    lookupGuarded.add(socket);
    return true;
  }
  /** true = let node continue; false = blocked and logged. Literal addresses are judged by value, names by what they resolve to. */
  function dgramAllowed(socket, address, port) {
    if (typeof address !== "string") return true; // connected send / default loopback / invalid input that node itself rejects
    const where = { via: "dgram", host: address.slice(0, 160), ...(port === undefined ? {} : { port }) };
    if (net.isIP(address.replace(/^\[|\]$/g, "")) !== 0) {
      if (isLoopbackHost(address)) return true;
      emit({ type: "egress_blocked", ...where });
      return false;
    }
    if (!isLoopbackHost(address)) {
      emit({ type: "egress_blocked", ...where });
      return false;
    }
    if (guardDgramLookup(socket)) return true;
    emit({ type: "egress_blocked", ...where, note: "lookup_not_guardable" });
    return false;
  }
  function failAsync(socket, callback, error) {
    if (typeof callback === "function") process.nextTick(callback, error);
    else process.nextTick(() => socket.emit("error", error));
  }

  const realSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function sysSend(msg, ...rest) {
    // send(msg, port[, address][, cb]) | send(msg, offset, length, port[, address][, cb]) | send(msg[, cb]) on a connected socket
    const callback = typeof rest[rest.length - 1] === "function" ? rest[rest.length - 1] : undefined;
    const positional = rest.filter((v) => typeof v !== "function");
    const address = positional.length === 2 || positional.length === 4 ? positional[positional.length - 1] : undefined;
    const port = positional.length === 2 ? positional[0] : positional.length === 4 ? positional[2] : undefined;
    if (!dgramAllowed(this, address, port)) {
      failAsync(this, callback, blockedError(address, undefined, "dgram"));
      return undefined;
    }
    return realSend.call(this, msg, ...rest);
  };
  const realDgramConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function sysDgramConnect(port, address, callback) {
    const cb = typeof address === "function" ? address : callback;
    const host = typeof address === "string" ? address : undefined;
    if (!dgramAllowed(this, host, port)) {
      if (typeof cb === "function") this.removeListener("connect", cb);
      failAsync(this, cb, blockedError(host, undefined, "dgram"));
      return undefined;
    }
    return realDgramConnect.call(this, port, address, callback);
  };
  // `bind` is a listen: an unbound `send`/`connect` binds with `bind({ port: 0, exclusive: true }, null)` through this same method, so every UDP socket
  // that can receive is judged here. No/unspecified address -> loopback (as `net.Server#listen`), an explicit external address -> blocked.
  const realDgramBind = dgram.Socket.prototype.bind;
  dgram.Socket.prototype.bind = function sysDgramBind(...args) {
    const plan = planDgramBind(this.type, args);
    if (plan.action === "deny") {
      const err = deny("dgram", plan.host, plan.port, { note: "bind" });
      process.nextTick(() => this.emit("error", err));
      return this;
    }
    if (plan.action === "rewrite") emit({ type: "listen_rewritten", via: "dgram", host: plan.from, ...(plan.port === undefined ? {} : { port: plan.port }), to: plan.to });
    return realDgramBind.apply(this, plan.args);
  };
  HOOKS.push("dgram");

  // ---- 2e. processes, worker threads and native bindings ---------------------------------------------------------------------------
  function describeCommand(file, args) {
    const base = basename(String(file ?? "")) || "(unknown)";
    const list = Array.isArray(args) ? args : [];
    const dash = list.indexOf("-c");
    if (/^(?:ba|da|z|k|a)?sh$/.test(base) && dash >= 0 && typeof list[dash + 1] === "string") return `${base}:${basename(list[dash + 1].trim().split(/\s+/)[0] ?? "")}`.slice(0, 120);
    return base.slice(0, 120);
  }
  function spawnAllowed(file) {
    return SPAWN_ALLOW.has(String(file));
  }
  const realChildSpawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function sysChildSpawn(options) {
    const file = options && options.file;
    if (!spawnAllowed(file)) throw deny("spawn", describeCommand(file, options && options.args));
    return realChildSpawn.call(this, options);
  };
  for (const name of ["spawnSync", "execSync", "execFileSync"]) {
    const real = cp[name];
    cp[name] = function sysSyncSpawn(command, ...rest) {
      if (!spawnAllowed(command)) throw deny("spawn", name === "execSync" ? describeCommand("sh", ["sh", "-c", String(command)]) : describeCommand(command, Array.isArray(rest[0]) ? rest[0] : []));
      return real.call(this, command, ...rest);
    };
  }
  // `process.execve` replaces the running process image (this preload included) with a fresh node/any binary: the same as starting a process.
  if (typeof process.execve === "function") {
    process.execve = function sysExecve(file, args) {
      throw deny("spawn", describeCommand(file, args), undefined, { note: "execve" });
    };
  }
  HOOKS.push("spawn");

  const RealWorker = wt.Worker;
  class SysWorker extends RealWorker {
    constructor(filename, options) {
      const opts = options !== null && typeof options === "object" ? options : {};
      const dataUrl = (typeof filename === "string" && /^data:/i.test(filename)) || (filename instanceof URL && filename.protocol === "data:");
      if (opts.eval === true || dataUrl) throw deny("worker", opts.eval === true ? "eval" : "data-url");
      // The thread must run THIS preload too: whatever execArgv the caller asked for is replaced by the parent's own (which carries `--import`).
      super(filename, { ...opts, execArgv: [...process.execArgv] });
    }
  }
  Object.defineProperty(SysWorker, "name", { value: "Worker" });
  wt.Worker = SysWorker;
  HOOKS.push("worker");

  // `process.binding` hands out the raw handles that net/dns/dgram/child_process are built on: anything that can open a socket or start a process.
  const BLOCKED_BINDINGS = new Set(["tcp_wrap", "udp_wrap", "cares_wrap", "pipe_wrap", "tls_wrap", "process_wrap", "spawn_sync"]);
  const realBinding = process.binding;
  if (typeof realBinding === "function") {
    process.binding = function sysBinding(name) {
      if (BLOCKED_BINDINGS.has(String(name))) throw deny("binding", String(name));
      return realBinding.call(this, name);
    };
    HOOKS.push("binding");
  }

  // The ESM facades of builtin modules are snapshots taken when they were first imported (this file imports them before patching): without this
  // `import { lookup } from "node:dns"` or `import { spawn } from "node:child_process"` in application code would still see the originals.
  syncBuiltinESMExports();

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
  // Valgfritt (`clock=early`): installer før applikasjonen lastes. Kode som fanger `Date.now` ved oppstart følger da også `shiftTime`; forskyvningen er 0 til testen ber om den. Rategrensene måler vinduene med den MONOTONE klokken,
  // så den flyttes også i denne modusen («tid har gått» gjelder begge). Uten `early` er `performance.now` urørt (vakthunden og andre måler ekte forløpt tid).
  if (cfg.get("clock") === "early") {
    installDateShift();
    const realPerfNow = performance.now.bind(performance);
    Object.defineProperty(performance, "now", { configurable: true, writable: true, value: () => realPerfNow() + shiftMs });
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
  emit({ type: "preload_active", pid: process.pid, node: process.version, ipc: typeof process.send === "function", routes: Object.keys(ROUTES).length, hooks: HOOKS.length });

  const rejected = (error, code) => Boolean(error && (error.code === code || (error.cause && error.cause.code === code)));
  /** One probe: `start` runs inside `asProbe` and returns a promise/value; `ok(error)` judges the rejection. Resolves true only when the vector was rejected. */
  function probeVector(start, ok) {
    return new Promise((resolve) => {
      let pending;
      try {
        pending = asProbe(start);
      } catch (error) {
        resolve(ok(error));
        return;
      }
      Promise.resolve(pending).then(
        () => resolve(false),
        (error) => resolve(ok(error))
      );
      setTimeout(() => resolve(false), 5_000).unref();
    });
  }
  const socketRejection = (socket) => new Promise((_resolve, reject) => {
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.destroy();
      _resolve(undefined);
    });
  });
  const viaCallback = (call) => new Promise((_resolve, reject) => call((error) => (error ? reject(error) : _resolve(undefined))));

  async function selfTest() {
    const dnsBlocked = (e) => Boolean(e && e.code === "ENOTFOUND" && /sys_egress_blocked/.test(String(e.message)));
    const result = {};
    result.net = await probeVector(() => socketRejection(net.connect({ host: "192.0.2.250", port: 9 })), (e) => rejected(e, "ESYSEGRESS"));
    result.fetch = await probeVector(() => globalThis.fetch("https://sys-preload-selftest.invalid/"), (e) => rejected(e, "ESYSEGRESS"));
    result.dns = await probeVector(() => dns.promises.lookup("sys-preload-selftest.invalid"), dnsBlocked);
    result.dns_callback = await probeVector(() => viaCallback((cb) => dns.lookup("sys-preload-selftest.invalid", (e) => cb(e))), dnsBlocked);
    result.dns_resolve = await probeVector(() => viaCallback((cb) => dns.resolve4("sys-preload-selftest.invalid", (e) => cb(e))), dnsBlocked);
    result.dgram = await probeVector(() => viaCallback((cb) => {
      const socket = dgram.createSocket("udp4");
      socket.send(Buffer.from("x"), 9, "192.0.2.250", (e) => {
        socket.close();
        cb(e);
      });
    }), (e) => rejected(e, "ESYSEGRESS"));
    result.spawn = await probeVector(() => cp.spawn("sys-preload-selftest-cmd", []), (e) => rejected(e, "ESYSEGRESS"));
    result.unix = await probeVector(() => socketRejection(net.connect({ path: "/sys-preload-selftest.sock" })), (e) => rejected(e, "ESYSEGRESS"));
    result.binding = await probeVector(() => process.binding("tcp_wrap"), (e) => rejected(e, "ESYSEGRESS"));
    result.worker = await probeVector(() => new wt.Worker("0", { eval: true }), (e) => rejected(e, "ESYSEGRESS"));
    result.listen = await probeVector(() => {
      const server = net.createServer();
      return new Promise((_resolve, reject) => {
        server.once("error", reject);
        server.listen({ port: 0, host: "192.0.2.250" });
      });
    }, (e) => rejected(e, "ESYSEGRESS"));
    // 192.0.2.250 is not a local address: a hook that failed to block would fail on its own (EADDRNOTAVAIL), never open anything.
    result.inspector = await probeVector(() => inspector.open(0, "192.0.2.250"), (e) => rejected(e, "ESYSEGRESS"));
    result.dgram_bind = await probeVector(() => new Promise((_resolve, reject) => {
      const socket = dgram.createSocket("udp4");
      socket.once("error", (error) => {
        socket.close();
        reject(error);
      });
      socket.once("listening", () => {
        socket.close();
        _resolve(undefined);
      });
      socket.bind(0, "192.0.2.250");
    }), (e) => rejected(e, "ESYSEGRESS"));
    if (typeof process.execve === "function") result.execve = await probeVector(() => process.execve("sys-preload-selftest-cmd", ["sys-preload-selftest-cmd"], {}), (e) => rejected(e, "ESYSEGRESS"));
    return result;
  }

  if (typeof process.send === "function") {
    safeSend({ type: "SYS_PRELOAD_ACTIVE", name: NAME, pid: process.pid, routes: Object.keys(ROUTES).sort(), hooks: [...HOOKS] });
    process.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "SYS_SELFTEST") {
        selfTest().then(
          (r) => safeSend({ type: "SYS_SELFTEST_RESULT", id: msg.id, ok: Object.values(r).every((v) => v === true), result: r }),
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
