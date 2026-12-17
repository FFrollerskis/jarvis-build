// Guard probe (kun test): en engangskjøring (som migrate/enroll-CLI-ene) uten readiness. Avslutter selv: kode 0 er «ferdig», `--fail` gir kode 5.
// `--serve` etterligner en TJENESTE som avslutter av seg selv med kode 0 etter å ha meldt seg klar (det en tjeneste aldri skal gjøre).
if (process.argv.includes("--serve")) {
  console.log("ONESHOT_SERVING");
  setTimeout(() => process.exit(0), 700);
} else {
  process.exit(process.argv.includes("--fail") ? 5 : 0);
}
