// Guard probe (kun test): en «preload» som i FØRSTE oppstart melder en ufullstendig hook-liste og skriver EADDRINUSE (en oppstart som prøves på nytt), og som i
// neste oppstart melder alle hookene. «Første» avgjøres av en markørfil (argv[2]) som preloaden selv skriver. Beviser at en håndtrykkfeil fra ett forsøk ikke
// henger igjen i det neste: harnessen nullstiller den ved hvert forsøk.
import { existsSync, writeFileSync } from "node:fs";

const marker = process.argv[2];
const first = marker === undefined || !existsSync(marker);
if (marker !== undefined && first) writeFileSync(marker, "x");
if (first) console.error("Error: listen EADDRINUSE: address already in use 127.0.0.1:1");
if (typeof process.send === "function") {
  const hooks = first ? ["fetch"] : ["fetch", "net", "unix", "listen", "dns", "dgram", "spawn", "worker", "binding"];
  process.send({ type: "SYS_PRELOAD_ACTIVE", name: "flaky", pid: process.pid, hooks });
  process.on("message", () => undefined);
  if (process.channel && typeof process.channel.unref === "function") process.channel.unref();
}
setInterval(() => undefined, 1_000);
