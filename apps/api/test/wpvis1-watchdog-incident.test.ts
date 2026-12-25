import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { IncidentService } from "@jarvis/incidents";
import { KillSwitch } from "@jarvis/policy";
import { MemoryAlertSink, Watchdog, costExplosionCheck, costWarningCheck } from "@jarvis/watchdog";
import { createWatchdogIncidentBridge } from "../src/incident-producers.ts";
import { SF6_OWNER_PERSON, SF6_OWNER_TENANT, SF6_SUBJECTS, startRig, type Rig } from "./support/secfix6-harness.ts";

/**
 * WP-VIS1: vakthundens beløp er eierens. Kjeden er den ekte: `costExplosionCheck`/`costWarningCheck` mot ekte Postgres (app-rolle, RLS) -> `Watchdog` -> observatøren -> incident-produsenten
 * (`createWatchdogIncidentBridge`, slik workeren kobler den) -> `IncidentService` -> API-rutene `/incidents/list` og `/incidents/get`, som ikke har eier-port. Eierens varsel er uendret.
 * Kun grant-lageret og identitetsoppslaget er faket (se `secfix6-harness`).
 */
const SPENT_ORE = 1_234_500;
const HARD_ORE = 100_000;
const WARN_ORE = 50_000;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let route: Rig;
const sink = new MemoryAlertSink();

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-vis1wd-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_vis1wd LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_vis1wd");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${SF6_OWNER_TENANT}','VIS1WD','person');
    INSERT INTO people (person_id, display_name) VALUES ('${SF6_OWNER_PERSON}','Eier'), ('person-sf6-member','Medlem');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${SF6_OWNER_PERSON}','${SF6_OWNER_TENANT}'), ('person-sf6-member','${SF6_OWNER_TENANT}');
  `);
  await admin.query("INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model, purpose) VALUES ($1, 'model:anthropic', $2, 'anthropic', 'vis1wd-modell', 'CHAT')", [SF6_OWNER_TENANT, SPENT_ORE]);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_vis1wd", password: "pw2" });

  // To tikk, som i drift: det første aktiverer bryteren, det andre finner den allerede på. Observatøren er den workeren kobler.
  const bridge = createWatchdogIncidentBridge({ pool: app, tenantId: SF6_OWNER_TENANT, log: () => undefined });
  const watchdog = new Watchdog(sink, {} as never, 5_000);
  watchdog.register(costExplosionCheck(app, new KillSwitch(app, { owner_person_id: SF6_OWNER_PERSON }), SF6_OWNER_PERSON, SF6_OWNER_TENANT, HARD_ORE));
  watchdog.register(costWarningCheck(app, SF6_OWNER_TENANT, WARN_ORE));
  let pending: Promise<void> = Promise.resolve();
  watchdog.setObserver((report) => { pending = bridge.observe(report); return pending; });
  await watchdog.tick();
  await pending;
  await watchdog.tick();
  await pending;

  // Hendelsene ligger i produsentens minnerom (`business`); identiteten må derfor ha det rommet (de øvrige feltene som standardsubjektene).
  route = await startRig({
    incidents: { service: new IncidentService(app), pool: app },
    grants: {
      verify: async (token: string) => {
        const s = SF6_SUBJECTS[token];
        if (s === undefined) return { ok: false, reason: "grant_invalid" };
        return { ok: true, grant: { person_id: s.person_id, tenant_id: s.tenant_id, memory_space: "business", session_id: `s-${token}`, device_id: `d-${token}`, channel: s.channel, auth_strength: s.auth_strength } };
      }
    }
  });
}, 240_000);

afterAll(async () => {
  await route?.close();
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

type Evidence = { summary: string; source_ref: string };
type IncidentView = { incident_id: string; title: string };

describe("vakthundens kostnadsbeløp i hendelser", () => {
  it("eierens varsel er uendret: beløpene står i teksten som sendes", () => {
    expect(sink.alerts.map((a) => [a.check, a.message])).toEqual([
      ["cost_explosion", "kill switch aktivert (12345 kr)"],
      ["cost_warning", "månedlig kostnad er over varselgrensen (500 kr)"],
      ["cost_explosion", "over hardgrense (kill switch allerede aktiv)"]
    ]);
  });

  it("et medlem ser hendelsene og at sjekkene slo ut, aldri et beløp (liste og enkeltoppslag, alle bevisrader)", async () => {
    const list = await route.post("/incidents/list", { grant_token: "member-signed", status: "all" });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const incidents = list.body["incidents"] as IncidentView[];
    expect(incidents.map((i) => i.title).sort()).toEqual(["Overvåkingssjekk feilet: cost_explosion", "Overvåkingssjekk feilet: cost_warning"]);
    const responses: unknown[] = [list.body];
    const summaries: string[] = [];
    for (const incident of incidents) {
      const got = await route.post("/incidents/get", { grant_token: "member-signed", incident_id: incident.incident_id });
      expect(got.status, JSON.stringify(got.body)).toBe(200);
      responses.push(got.body);
      summaries.push(...(got.body["evidence"] as Evidence[]).map((e) => e.summary));
    }
    // Ikke-vakuøst: bevisene bærer sjekkens tekst.
    expect(summaries.some((s) => s.startsWith("kill switch aktivert"))).toBe(true);
    expect(summaries.some((s) => s.startsWith("månedlig kostnad er over varselgrensen"))).toBe(true);
    expect(summaries.some((s) => s.startsWith("over hardgrense"))).toBe(true);
    for (const summary of summaries) expect(summary, summary).not.toMatch(/\d\s*kr\b|12345/);
    // Hele svaret (tittel, overganger, bevis): ingen «N kr» og ikke øre-summen.
    for (const body of responses) expect(JSON.stringify(body)).not.toMatch(/\d\s*kr\b|1234500/);
  });
});
