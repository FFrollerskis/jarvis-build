// Guard probe (kun test): ignorerer SIGTERM (og sier fra at den gjorde det), så `stop()` må eskalere til SIGKILL for å få den ned.
process.on("SIGTERM", () => console.log("TERM_IGNORED"));
setInterval(() => undefined, 1_000);
console.log("TERM_PROBE_READY");
