// Guard probe (kun test): lederen av en prosessgruppe som starter ET medlem i samme gruppe og så avslutter selv (etter et sekund, så oppstartsfrasen
// rekker å bli sett). Medlemmet lever videre uten leder: kjernen holder gruppenummeret reservert så lenge noen i gruppen lever, og harnessen må fortsatt
// regne gruppen som sin (og stoppe den).
import { spawn } from "node:child_process";

const member = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
member.unref();
console.log(`MEMBER_PID ${member.pid}`);
setTimeout(() => process.exit(0), 1_000);
