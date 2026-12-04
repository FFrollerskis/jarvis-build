import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DeviceTrustService } from "@jarvis/core";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC4a fiks-runde 1 (testhull A: TS04/TS05): DETERMINISTISK test av låsrekkefølgen i `DeviceTrustService.handle` (person-/tenantomfang). Enhetsradene ligger FYSISK i omvendt rekkefølge av `device_id`. En samtidig transaksjon som låser i STIGENDE
 * device_id (som `revokeAllDevices` og `lockDeviceRowsOn`) og som har tatt den minste raden FØR signalet starter, gir en vranglås (40P01) hvis signalet låser i fysisk rekkefølge (uten `ORDER BY device_id`), og ingen vranglås hvis signalet sorterer.
 * Planleggeren tvinges til sekvensiell skanning for runtime-rollen (ellers kan en indeksskanning tilfeldigvis gi stigende rekkefølge og skjule en manglende `ORDER BY`).
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
const T = "t-fix1lo";
const P = "p-fix1lo";

beforeAll(async () => {
  db = await startMc3Db("wpmc4afix1lo");
  admin = db.admin;
  app = db.app;
  const role = "jarvis_wpmc4afix1lo_rt";
  for (const setting of ["enable_indexscan", "enable_bitmapscan", "enable_indexonlyscan"]) await admin.query(`ALTER ROLE ${role} SET ${setting} = off`);
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'LO', 'business')", [T]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [P]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [P, T]);
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

async function round(scope: "person" | "tenant", n: number): Promise<string> {
  // fysisk rekkefølge z, m, a (omvendt av sortert)
  for (const id of ["z", "m", "a"]) await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'web')", [`d-lo-${n}-${id}`, T, P]);
  const c1 = await app.connect();
  let error = "";
  try {
    await c1.query("BEGIN");
    await c1.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T]);
    // tx1: tar den MINSTE raden (a) først, slik som en stigende lås gjør
    await c1.query("SELECT device_id FROM devices WHERE tenant_id = $1 AND device_id = $2 FOR UPDATE", [T, `d-lo-${n}-a`]);
    const trust = new DeviceTrustService(app, { mode: "enforce" });
    const signal = trust.handle({ kind: "login_anomaly", tenant_id: T, scope: scope === "person" ? { kind: "person", person_id: P } : { kind: "tenant" } }).then(() => "", (e: Error) => String(e.message));
    await new Promise((r) => setTimeout(r, 400));
    // tx1: nå resten, i stigende rekkefølge (m, z) - låser raden signalet evt. allerede holder
    try {
      await c1.query("SELECT device_id FROM devices WHERE tenant_id = $1 AND device_id = ANY($2::text[]) ORDER BY device_id FOR UPDATE", [T, [`d-lo-${n}-a`, `d-lo-${n}-m`, `d-lo-${n}-z`]]);
      await c1.query("COMMIT");
    } catch (e) { error = String((e as Error).message); await c1.query("ROLLBACK").catch(() => undefined); }
    const sigErr = await signal;
    if (error === "") error = sigErr;
    else if (sigErr !== "") error += ` | signal: ${sigErr}`;
  } finally { c1.release(); }
  return error;
}

describe("testhull A (TS04, TS05): handle låser i stigende device_id", () => {
  for (const [scope, n] of [["person", 1], ["tenant", 2]] as const) {
    it(`omfang ${scope}: ingen vranglås mot en stigende lås som holder den minste raden først (en `+"`ORDER BY device_id`"+` som faller bort gir 40P01)`, async () => {
      const error = await round(scope, n);
      expect(error).toBe("");
    }, 60_000);
  }
});
