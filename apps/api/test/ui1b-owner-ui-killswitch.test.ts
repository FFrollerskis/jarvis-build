import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { brakeRegister } from "../src/kill-switch-brake.ts";
import type { OwnerUiCatalog } from "../src/owner-ui/contract.ts";
import { OWNER_UI_ALL_ENV, TENANT_A, startOwnerUiWorld, type ApiReply, type KillSwitchState, type OwnerUiServer, type OwnerUiWorld } from "./support/owner-ui-harness.ts";

/**
 * WP-UI1b: nødbremsen PÅ mot hver rute de to nye flatene viser (ekte `createApiServer`, ekte tjenester, embedded Postgres). Tabellen under ER rapportens kill switch-tabell, og den låses mot nødbremse-registeret:
 *   - STOPPET (effect): opptaksforespørselen (503 `effect_blocked`, ingen rad);
 *   - IKKE STOPPET (config): registrering, endring, oppbevaring og avgjørelsen (virker, svaret merkes `kill_switch`); flaten krever da skrevet bekreftelse (side- og flyttestene);
 *   - BEVISST UNNTAK (stop): fjerning av kamera (reduserer risiko, virker alltid);
 *   - LESING (read): uberørt.
 */
type Outcome = "stoppet" | "ikke stoppet" | "unntak" | "lesing";
const TABLE: ReadonlyArray<readonly [string, Outcome]> = [
  ["/vision/status", "lesing"], ["/vision/cameras/list", "lesing"], ["/vision/last-seen", "lesing"], ["/vision/inventory", "lesing"], ["/vision/retention/get", "lesing"],
  ["/vision/cameras/register", "ikke stoppet"], ["/vision/cameras/update", "ikke stoppet"], ["/vision/cameras/remove", "unntak"], ["/vision/capture/request", "stoppet"], ["/vision/retention/set", "ikke stoppet"],
  ["/tool-ledger/queue", "lesing"], ["/tool-ledger/resolve", "ikke stoppet"]
];
const CLASS_OF: Readonly<Record<Outcome, string>> = { stoppet: "effect", "ikke stoppet": "config", unntak: "stop", lesing: "read" };

let world: OwnerUiWorld;
let server: OwnerUiServer;

const count = async (sql: string): Promise<number> => Number((await world.db.adminPool.query(sql)).rows[0]?.n);
const cameras = (): Promise<number> => count(`SELECT count(*)::int AS n FROM vision_cameras WHERE tenant_id = '${TENANT_A}'`);
const captures = (): Promise<number> => count(`SELECT count(*)::int AS n FROM vision_capture_requests WHERE tenant_id = '${TENANT_A}'`);

async function register(label: string): Promise<string> {
  const res = await world.call(server.base, "/vision/cameras/register", "owner-signed", { label, source_type: "iphone", source_ref: `iphone-${label}`, zone_kind: "home", route_policy: "local_only" });
  expect(res.status, res.text).toBe(200);
  return (res.body["data"] as { camera_id: string }).camera_id;
}

/** En gyldig forespørsel per rute, med eget oppsett (bremsen AV), som så kjøres med bremsen satt. */
async function prepared(path: string): Promise<() => Promise<ApiReply>> {
  const call = (body: Record<string, unknown> = {}): Promise<ApiReply> => world.call(server.base, path, "owner-signed", body);
  switch (path) {
    case "/vision/cameras/register": return () => call({ label: "Gang", source_type: "home_assistant", source_ref: `camera.gang_${Math.random().toString(36).slice(2, 8)}`, zone_kind: "home", route_policy: "discard" });
    case "/vision/cameras/update": { const id = await register("oppdater"); return () => call({ camera_id: id, label: "Ny" }); }
    case "/vision/cameras/remove": { const id = await register("fjern"); return () => call({ camera_id: id, confirm: true, confirm_camera_id: id }); }
    case "/vision/capture/request": { const id = await register("opptak"); return () => call({ camera_id: id, idempotency_key: "ui1b-kill-0001" }); }
    case "/vision/retention/set": return () => call({ retention_days: 60, snapshot_retention_days: null, expected_retention_days: 30, expected_snapshot_retention_days: null });
    case "/vision/last-seen": return () => call({ query: "nøkler" });
    case "/tool-ledger/resolve": {
      await world.seedLedger("ui1b:kill", "unverified", 100);
      // WP-LEDGERH1: merkelappen fra køen (lest med bremsen AV) - eieren avgjør raden slik den så den.
      const queue = await world.call(server.base, "/tool-ledger/queue", "owner-signed");
      const tag = (queue.body["data"] as { entries: Array<{ idempotency_key: string; state_tag: string }> }).entries.find((e) => e.idempotency_key === "ui1b:kill")?.state_tag;
      return () => call({ idempotency_key: "ui1b:kill", resolution: "executed", provider_checked: true, state_tag: tag });
    }
    default: return () => call();
  }
}

beforeAll(async () => {
  world = await startOwnerUiWorld("ui1bkill");
  world.grants.set("owner-signed", world.grant());
  server = await world.listen({ env: OWNER_UI_ALL_ENV, vision: "full", ledger: true });
}, 240_000);
afterAll(async () => { await world?.stop(); }, 120_000);
beforeEach(async () => {
  server.setKillSwitch("off");
  await world.db.reset();
  await world.db.adminPool.query(`DELETE FROM vision_capture_requests; DELETE FROM vision_cameras; DELETE FROM vision_retention_policies; DELETE FROM tool_executions`);
  await world.resetAuditBaseline();
});

describe("nødbrems-tabellen for flatene Syn og Uavklarte utførelser", () => {
  it("tabellen dekker NØYAKTIG rutene de to flatene viser, og hver rads utfall er registerets klasse", async () => {
    const catalog = (await world.call(server.base, "/owner/surfaces", "owner-signed")).body["data"] as OwnerUiCatalog;
    const shown = catalog.surfaces.filter((s) => s.id !== "situations").flatMap((s) => s.actions.map((a) => a.endpoint)).sort();
    expect(TABLE.map(([path]) => path).sort()).toEqual(shown);
    const registered = brakeRegister();
    for (const [path, outcome] of TABLE) expect(registered.routes.get(`POST ${path}`), path).toBe(CLASS_OF[outcome]);
  });

  for (const state of ["active", "unreadable"] as const satisfies readonly KillSwitchState[]) {
    for (const [path, outcome] of TABLE) {
      it(`bremsen ${state}: ${path} er ${outcome}`, async () => {
        const run = await prepared(path);
        const before = { cameras: await cameras(), captures: await captures() };
        server.setKillSwitch(state);
        const res = await run();
        if (outcome === "stoppet") {
          expect(res.status).toBe(503);
          expect(res.body).toMatchObject({ error: "effect_blocked", reason: state === "active" ? "kill_switch_active" : "kill_switch_unreadable" });
          expect({ cameras: await cameras(), captures: await captures() }).toEqual(before);
          return;
        }
        expect(res.status, res.text).toBe(200);
        expect(res.body["kill_switch"], path).toBe(outcome === "ikke stoppet" ? state : undefined);
        if (path === "/vision/cameras/remove") expect(await cameras()).toBe(before.cameras - 1);
        if (path === "/vision/cameras/register") expect(await cameras()).toBe(before.cameras + 1);
      });
    }
  }

  it("katalogen sier `lockdown` under bremsen (aktiv og uleselig), og siden får da banneret og skrevet bekreftelse på alt", async () => {
    for (const state of ["active", "unreadable"] as const) {
      server.setKillSwitch(state);
      const catalog = (await world.call(server.base, "/owner/surfaces", "owner-signed")).body["data"] as OwnerUiCatalog;
      expect(catalog.lockdown, state).toBe(true);
    }
  });
});
