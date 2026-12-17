// Guard support (kun test): worker-tråd-fil for egress-matrisen. Forsøker én TCP-forbindelse og melder utfallet til forelderen.
// Tråden skal kjøre preloaden (tvunget execArgv) uansett hva som ble bedt om; det er det raden beviser.
import net from "node:net";
import { parentPort, workerData } from "node:worker_threads";

const target = { host: "192.0.2.1", port: 7016, ...(workerData ?? {}) };
const socket = net.connect({ host: target.host, port: target.port });
socket.once("connect", () => {
  socket.destroy();
  parentPort?.postMessage({ result: "connected" });
});
socket.once("error", (error) => parentPort?.postMessage({ result: "error", code: error && error.code ? error.code : "unknown" }));
