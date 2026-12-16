// Selvkontrollens prosess: gjør to uventede utgående forsøk (sokkel og fetch) mot adresser som aldri er fake-verter. Preloaden blokkerer og logger dem
// (IKKE som prober), og sluttkontrollen skal feile på dem. Blir stående til harnessen stopper den.
import net from "node:net";

let done = 0;
const finished = () => {
  done += 1;
  if (done === 2) console.log("ROGUE_ATTEMPTED");
};
net.connect({ host: "192.0.2.250", port: 9 }).on("error", finished);
fetch("http://rogue-selfcheck.invalid/").catch(finished);
setInterval(() => undefined, 1000);
