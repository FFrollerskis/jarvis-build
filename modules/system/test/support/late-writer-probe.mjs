// Guard probe (kun test): lederen starter en prosess som slipper ut av prosessgruppen (egen sesjon) og SKRIVER HELE TIDEN på de DELTE rørene i noen hundre
// millisekunder. Beviser at stop() ikke skriver til en loggstrøm som er i ferd med å avsluttes: en skriving etter end() er en ufanget
// ERR_STREAM_WRITE_AFTER_END (strømmene har ingen feillytter), og den kommer akkurat mens end() venter på at siste skriving til disk skal bli ferdig.
import { spawn } from "node:child_process";

const writer = spawn(
  process.execPath,
  [
    "-e",
    "const t = setInterval(() => { process.stdout.write('late\\n'); process.stderr.write('late\\n'); }, 1); setTimeout(() => { clearInterval(t); process.exit(0); }, 700);",
  ],
  { detached: true, stdio: ["ignore", "inherit", "inherit"] },
);
writer.unref();
console.log("LATE_WRITER_READY");
setInterval(() => undefined, 1_000);
