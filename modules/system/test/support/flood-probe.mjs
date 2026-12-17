// Guard probe (kun test): skriver én tidlig feillinje på stderr og deretter ~5 MB mer stderr (mer enn minnetaket på 4 MB), og forblir i live.
// Viser at en tidlig linje fortsatt finnes i `allStderr()`/`allOutput()` etter at halen har rullet forbi den.
process.stderr.write("EARLY_ERROR_LINE zz_early_failure\n");
const chunk = `${"x".repeat(1023)}\n`;
let left = 5 * 1024;
const pump = () => {
  while (left > 0) {
    left -= 1;
    if (!process.stderr.write(chunk)) {
      process.stderr.once("drain", pump);
      return;
    }
  }
  process.stderr.write("LATE_ERROR_LINE zz_late_failure\n", () => console.log("FLOOD_DONE"));
};
pump();
setInterval(() => undefined, 1_000);
