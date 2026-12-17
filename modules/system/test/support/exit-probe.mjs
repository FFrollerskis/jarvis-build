// Guard probe (kun test): skriver en linje på stderr og avslutter med feilkode FØR den er klar, altså en oppstart som feiler for godt (ikke en som bare er
// treg). `--eaddrinuse` etterligner en port som er tatt: den ene feilen (foruten tidsfristen) oppstarten prøver på nytt.
if (process.argv.includes("--eaddrinuse")) console.error("Error: listen EADDRINUSE: address already in use 127.0.0.1:1");
else console.error("probe_exit_early");
process.exit(3);
