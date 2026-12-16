// Guard probe (kun test): lever til den stoppes og kan på IPC-forespørsel SABOTERE én blokkering i prosessen etter at preloaden er installert
// (erstatter den innsatte funksjonen med en som feiler på en vanlig måte, uten preloadens feilkode). Selvtesten (SYS_SELFTEST) må da melde
// akkurat den vektoren som ikke blokkert: det beviser at selvtesten dømmer på preloadens EGEN feilkode og ikke på «det feilet på en eller annen måte».
import cp from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import inspector from "node:inspector";
import net from "node:net";
import wt from "node:worker_threads";

setInterval(() => undefined, 1_000);

const generic = (code) => Object.assign(new Error(`generic_${code}`), { code });
const nextTickLast = (rest, error) => {
  const cb = rest[rest.length - 1];
  if (typeof cb === "function") process.nextTick(cb, error);
};

const SABOTAGE = {
  net() {
    net.Socket.prototype.connect = function sabotagedConnect() {
      process.nextTick(() => this.destroy(generic("ECONNREFUSED")));
      return this;
    };
  },
  // unix-stier slippes gjennom til en vanlig feil, tcp-forbindelser går fortsatt via preloadens egen sperre
  unix() {
    const previous = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function sabotagedUnixConnect(...args) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (first !== null && typeof first === "object" && first.path) {
        process.nextTick(() => this.destroy(generic("ENOENT")));
        return this;
      }
      return previous.apply(this, args);
    };
  },
  fetch() {
    globalThis.fetch = () => Promise.reject(new TypeError("fetch failed", { cause: generic("ECONNREFUSED") }));
  },
  dns() {
    dns.promises.lookup = () => Promise.reject(generic("ENOTFOUND"));
  },
  dns_callback() {
    dns.lookup = (_host, ...rest) => {
      nextTickLast(rest, generic("ENOTFOUND"));
      return {};
    };
  },
  dns_resolve() {
    dns.resolve4 = (_host, ...rest) => {
      nextTickLast(rest, generic("ENOTFOUND"));
    };
  },
  dgram() {
    dgram.Socket.prototype.send = function sabotagedSend(_msg, ...rest) {
      nextTickLast(rest, generic("ECONNREFUSED"));
    };
  },
  spawn() {
    cp.ChildProcess.prototype.spawn = () => {
      throw generic("ENOENT");
    };
  },
  binding() {
    process.binding = () => {
      throw generic("ERR_ACCESS_DENIED");
    };
  },
  worker() {
    wt.Worker = class SabotagedWorker {
      constructor() {
        throw generic("ERR_WORKER_PATH");
      }
    };
  },
  listen() {
    net.Server.prototype.listen = function sabotagedListen() {
      process.nextTick(() => this.emit("error", generic("EADDRNOTAVAIL")));
      return this;
    };
  },
  execve() {
    process.execve = () => {
      throw generic("ENOENT");
    };
  },
  inspector() {
    inspector.open = () => {
      throw generic("ERR_INSPECTOR_ALREADY_ACTIVATED");
    };
  },
  dgram_bind() {
    dgram.Socket.prototype.bind = function sabotagedBind() {
      process.nextTick(() => this.emit("error", generic("EADDRNOTAVAIL")));
      return this;
    };
  },
  // «Åpne» varianter: vektoren avvises ikke og feiler ikke heller (den lykkes stille eller svarer aldri). Selvtesten må melde den som ikke blokkert.
  binding_open() {
    process.binding = () => ({});
  },
  fetch_open() {
    globalThis.fetch = () => Promise.resolve(new Response(null, { status: 204 }));
  },
  dns_hang() {
    dns.promises.lookup = () => new Promise(() => undefined);
  }
};

process.on("message", (message) => {
  if (message && message.type === "PROBE_BREAK" && typeof process.send === "function") {
    const sabotage = SABOTAGE[message.vector];
    if (sabotage === undefined) throw new Error(`unknown_sabotage:${message.vector}`);
    sabotage();
    process.send({ type: "PROBE_BREAK_RESULT", id: message.id });
  }
});
console.log("SABOTAGE_PROBE_READY");
