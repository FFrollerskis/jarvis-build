// Guard probe (kun test): en «preload» som melder alle ni hooks og avslutter umiddelbart etterpå med koden i argv[2] (standard 5). Prosessen er da død
// før harnessen regner oppstarten som ferdig: dødsfallet i vinduet mellom håndtrykk og «ferdig startet» skal telle som en stille død (kode ulik 0),
// og kode 0 for en engangskjøring (uten readiness) skal ikke.
if (typeof process.send === "function") {
  const hooks = ["fetch", "net", "unix", "listen", "dns", "dgram", "spawn", "worker", "binding"];
  const code = Number(process.argv[2] ?? "5");
  process.send({ type: "SYS_PRELOAD_ACTIVE", name: "early-exit", pid: process.pid, hooks }, () => process.exit(code));
}
setInterval(() => undefined, 1_000);
