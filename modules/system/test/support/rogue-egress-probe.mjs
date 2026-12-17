// Selvkontrollens prosess: gjør tre uventede utgående forsøk (sokkel og fetch fra hovedtråden, en sokkel fra en worker-tråd) mot adresser som aldri er
// fake-verter. Preloaden blokkerer og logger dem (IKKE som prober), og sluttkontrollen skal feile på dem. Worker-tråden har ingen IPC-kanal til
// harnessen: hendelsen står KUN i egress-filen, og bare filinnhentingen i sluttkontrollen får den med. Blir stående til harnessen stopper den.
import net from "node:net";
import { Worker } from "node:worker_threads";

let done = 0;
const finished = () => {
  done += 1;
  if (done === 3) console.log("ROGUE_ATTEMPTED");
};
net.connect({ host: "192.0.2.250", port: 9 }).on("error", finished);
fetch("http://rogue-selfcheck.invalid/").catch(finished);
new Worker(new URL("./rogue-worker.mjs", import.meta.url)).on("message", finished);
setInterval(() => undefined, 1000);
