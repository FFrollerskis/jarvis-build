import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { actorOwner } from "../../../modules/situations/test/support/wpg4-db.ts";
import { brakeRegister } from "../src/kill-switch-brake.ts";
import type { OwnerUiCatalog } from "../src/owner-ui/contract.ts";
import { ROUTES } from "../src/situation-signal-routes.ts";
import { TENANT_A, startOwnerUiWorld, type OwnerUiServer, type OwnerUiWorld } from "./support/owner-ui-harness.ts";

/**
 * WP-UI1 (UI1a), «Regel 6 og regel 2» (nødbremsen, SECFIX4): per flate, med kill switch PÅ, en tabell (rute -> stoppet / ikke stoppet / bevisst unntak med kilde), og katalogens `lockdown`-felt (fail closed).
 * Alle situasjonsrutene endrer KUN Jarvis' egen konfigurasjon i databasen (ingen virkning utenfor Jarvis): ingen av dem stoppes av nødbremsen (klassene `read`, `config`, `stop`), og det er nettopp derfor flaten viser en
 * lockdown-advarsel og krever skrevet bekreftelse for HVER skriving (siden bevises i `ui1a-owner-ui-page.test.ts`). `config`-ruter bærer markøren `kill_switch` for eieren; tabellen under skrives til konsollen for rapporten.
 */
let world: OwnerUiWorld;
let server: OwnerUiServer;
const SUB = { source: "home_assistant", event_type: "door_open_too_long", filter: { entities: [{ entity_id: "binary_sensor.inngang", role: "door" }] } };

beforeAll(async () => {
  world = await startOwnerUiWorld("ui1aks");
  world.grants.set("owner-signed", world.grant());
  world.grants.set("other-signed", world.grant({ person_id: "person-g4-other", session_id: "s-other", device_id: "web-other" }));
  server = await world.listen();
}, 240_000);
afterAll(async () => { await world?.stop(); }, 120_000);
beforeEach(async () => {
  await world.db.reset();
  await world.resetAuditBaseline();
  server.setKillSwitch("off");
});

const catalogOf = async (target: OwnerUiServer = server): Promise<OwnerUiCatalog> => (await world.call(target.base, "/owner/surfaces", "owner-signed")).body["data"] as OwnerUiCatalog;

describe("katalogens `lockdown` følger den durable kill switchen (fail closed)", () => {
  it("av: false; på: true; kan ikke leses: true (aldri en stille false); samme tjener, per forespørsel (ingen cache)", async () => {
    expect((await catalogOf()).lockdown).toBe(false);
    server.setKillSwitch("active");
    expect((await catalogOf()).lockdown).toBe(true);
    server.setKillSwitch("unreadable");
    expect((await catalogOf()).lockdown).toBe(true);
    server.setKillSwitch("off");
    expect((await catalogOf()).lockdown).toBe(false);
  });

  it("uten nødbrems-kobling i det hele tatt er `lockdown` true (feilkobling = fail closed)", async () => {
    const unwired = await world.listen({ killSwitch: "absent" });
    expect((await catalogOf(unwired)).lockdown).toBe(true);
  });

  it("katalogen forblir LESBAR under nødbrems (klassen `read` bremses ikke): 200 med flatene intakte og lockdown", async () => {
    for (const state of ["active", "unreadable"] as const) {
      server.setKillSwitch(state);
      const res = await world.call(server.base, "/owner/surfaces", "owner-signed");
      expect(res.status, state).toBe(200);
      expect(res.headers.get("cache-control"), state).toBe("no-store");
      expect((res.body["data"] as OwnerUiCatalog).surfaces.map((s) => s.id), state).toEqual(["situations"]);
      expect(res.body["kill_switch"], state).toBeUndefined();
    }
  });
});

describe("tabellen: hver rute i flaten med kill switch PÅ (og ikke leselig)", () => {
  /** Gyldig kropp per rute (så vi ser en ekte virkning, ikke en 400). Abonnementet opprettes først slik at av/på og fjerning har noe å virke på. */
  const bodyFor = (path: string, subscriptionId: string): Record<string, unknown> => {
    switch (path) {
      case "/situations/signals/subscriptions/subscribe": return SUB;
      case "/situations/signals/subscriptions/set-enabled": return { subscription_id: subscriptionId, enabled: false };
      case "/situations/signals/subscriptions/remove": return { subscription_id: subscriptionId, confirm: true, confirm_subscription_id: subscriptionId };
      case "/situations/signals/quiet-bypass": return { enabled: true };
      case "/situations/signals/assessments": case "/situations/signals/simulate": return { situation_id: "sit-ukjent" };
      case "/situations/signals/feedback": return { situation_id: "sit-ukjent", verdict: "noise" };
      case "/situations/signals/rule-tuning/reset": return { rule_key: "home_assistant:door_open_too_long" };
      default: return {};
    }
  };
  const ORDER = Object.keys(ROUTES);

  it("INGEN rute stoppes (alle er databasen-kun): `read`, `config` og `stop` slipper gjennom med kill switch på og når den ikke kan leses; `config` bærer markøren, de øvrige ikke", async () => {
    const rows: string[] = ["| rute | klasse (register) | tilgang | på | ikke leselig |", "|---|---|---|---|---|"];
    for (const path of ORDER) {
      const cls = brakeRegister().routes.get(`POST ${path}`);
      const spec = ROUTES[path]!;
      const cells: string[] = [];
      for (const state of ["active", "unreadable"] as const) {
        server.setKillSwitch("off");
        const created = await world.db.registry.subscribe(TENANT_A, "home", SUB, actorOwner);
        server.setKillSwitch(state);
        const res = await world.call(server.base, path, "owner-signed", bodyFor(path, created.subscription_id));
        expect(res.status, `${path} ${state}`).not.toBe(503);
        expect(res.body["error"], `${path} ${state}`).not.toBe("effect_blocked");
        expect(["read", "config", "stop"], path).toContain(cls);
        if (cls === "config") expect(res.body["kill_switch"], `${path} ${state}`).toBe(state);
        else expect(res.body["kill_switch"], `${path} ${state}`).toBeUndefined();
        cells.push(`ikke stoppet (${res.status}${res.body["kill_switch"] ? `, kill_switch: ${String(res.body["kill_switch"])}` : ""})`);
        server.setKillSwitch("off");
        await world.db.reset();
      }
      expect(cls === "read" ? "owner_read" : "owner_write", path).toBe(spec.access);
      rows.push(`| POST ${path} | ${String(cls)} | ${spec.access} | ${cells[0]} | ${cells[1]} |`);
    }
    // Tabellen står i konsollen (innhold for rapporten og runbook §7): ingen bevisste unntak finnes, fordi ingen rute har virkning utenfor databasen.
    console.log(`\nKILL SWITCH-TABELL (UI1a, situasjonsflaten)\n${rows.join("\n")}\nBevisste unntak: ingen (alle ruter er databasen-kun: klassene read/config/stop i config/security/kill-switch-routes.json)\n`);
  });

  it("skriving under kill switch PÅ virker faktisk (databasen endres): abonnement opprettes og fjernes mens bremsen er på, og hver endring revideres", async () => {
    server.setKillSwitch("active");
    const created = await world.call(server.base, "/situations/signals/subscriptions/subscribe", "owner-signed", SUB);
    expect(created.status).toBe(200);
    expect(created.body["kill_switch"]).toBe("active");
    const id = String((created.body["data"] as Record<string, unknown>)["subscription_id"]);
    expect((await world.db.registry.list(TENANT_A, "home")).map((r) => r.subscription_id)).toEqual([id]);
    const removed = await world.call(server.base, "/situations/signals/subscriptions/remove", "owner-signed", { subscription_id: id, confirm: true, confirm_subscription_id: id });
    expect(removed.status).toBe(200);
    expect(removed.body["kill_switch"]).toBeUndefined(); // `stop`: virker alltid, uten markør
    expect(await world.db.registry.list(TENANT_A, "home")).toEqual([]);
    expect((await world.audit("situation.")).length).toBeGreaterThanOrEqual(2);
  });

  it("markøren settes kun for eieren: en annen person får 403 owner_required uten markør (ingen bremsetilstand lekker)", async () => {
    server.setKillSwitch("active");
    const res = await world.call(server.base, "/situations/signals/subscriptions/subscribe", "other-signed", SUB);
    expect(res.status).toBe(403);
    expect(res.body["error"]).toBe("owner_required");
    expect(res.body["kill_switch"]).toBeUndefined();
  });

  it("registeret og flaten er enige: lesinger er `read`, subscribe/set-enabled/quiet-bypass/feedback/reset er `config`, fjern er `stop`", () => {
    const expected: Record<string, string> = {
      "/situations/signals/subscriptions/list": "read", "/situations/signals/status": "read", "/situations/signals/log": "read", "/situations/signals/assessments": "read", "/situations/signals/simulate": "read", "/situations/signals/rule-tuning": "read",
      "/situations/signals/subscriptions/subscribe": "config", "/situations/signals/subscriptions/set-enabled": "config", "/situations/signals/quiet-bypass": "config", "/situations/signals/feedback": "config", "/situations/signals/rule-tuning/reset": "config",
      "/situations/signals/subscriptions/remove": "stop"
    };
    expect(Object.keys(expected).sort()).toEqual(ORDER.sort());
    for (const [path, cls] of Object.entries(expected)) expect(brakeRegister().routes.get(`POST ${path}`), path).toBe(cls);
    expect(brakeRegister().routes.get("POST /owner/surfaces")).toBe("read");
  });
});
