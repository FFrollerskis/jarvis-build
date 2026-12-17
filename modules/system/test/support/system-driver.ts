// Guard driver (kun test): booter et ekte System (Postgres + api) i en egen prosess og venter. Foreldreprosessen (flyten sys-selfcheck) sender SIGTERM og
// beviser at ingenting blir igjen: ingen api-gruppe, ingen Postgres-postmaster, ingen datamappe og ingen tmp-mappe.
import { readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { System } from "../../src/harness.ts";

const system = await System.create({ label: "hardexit" });
const api = await system.startApi();
const postmaster = Number((readFileSync(join(system.db.dataDir, "postmaster.pid"), "utf8").split("\n")[0] ?? "").trim());
writeSync(1, `${JSON.stringify({ ready: true, tmp: system.tmp, pgDir: system.db.dataDir, postmaster, api: api.proc.pid })}\n`);
setInterval(() => undefined, 1_000);
