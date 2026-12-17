// Selvkontroll (kun test): kjører i en worker-tråd under preloaden (execArgv tvinges fra forelderen) og prøver én utgående forbindelse. Tråden har ingen
// IPC-kanal til harnessen, så preloadens hendelse (proc `<navn>#t<id>`) står bare i egress-filen.
import net from "node:net";
import { parentPort } from "node:worker_threads";

net.connect({ host: "192.0.2.251", port: 9 }).on("error", () => parentPort?.postMessage("done"));
