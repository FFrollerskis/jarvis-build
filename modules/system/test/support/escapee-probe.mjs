// Guard probe (kun test): lederen starter en prosess som slipper ut av prosessgruppen (egen sesjon) og som skriver på de DELTE rørene en stund etter at lederen
// er drept. Beviser at loggingen tåler utdata som kommer etter `stop()` (loggstrømmene er da avsluttet: en skriving på en avsluttet strøm ville kastet).
import { spawn } from "node:child_process";

const escapee = spawn(
  process.execPath,
  ["-e", "setTimeout(() => { console.log('LATE_STDOUT'); console.error('LATE_STDERR'); }, 1500); setTimeout(() => process.exit(0), 1800);"],
  { detached: true, stdio: ["ignore", "inherit", "inherit"] }
);
escapee.unref();
console.log("ESCAPEE_READY");
setInterval(() => undefined, 1_000);
