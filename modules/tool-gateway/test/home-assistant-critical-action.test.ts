import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, PgApprovalStore, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, homeAssistantTools, type SecretProvider, type ToolTransport } from "@jarvis/tool-gateway";

/**
 * UA-8 akseptansekriterium 3: "kritiske hjemme-/bilhandlinger verifiserer
 * faktisk resulterende tilstand og gjør feil synlige umiddelbart."
 *
 * `ToolGateway.execute()` sin generiske klasse C/D preflight→execute→readback-
 * pipeline er allerede bevist generisk andre steder (se
 * `modules/tool-gateway/test/ua1-p1a-dclass-mesh.test.ts` og
 * `modules/tool-gateway/test/fase9-home.test.ts`, sistnevnte for HA-spesifikk
 * godkjenningsgating). Denne filen beviser IKKE pipelinen på nytt generisk -
 * den beviser den SPESIFIKT for `home-assistant.ts` sine to klasse D-
 * handlinger (`lock_set`, `alarm_set`) med en HA-realistisk fake-transport som
 * har egen tilstand per entity/rom og kan simulere hvert feilpunkt (preflight/
 * mutasjon/readback) uavhengig og entitets-/rom-eksistens.
 *
 * Godkjenningsgating (signert approval kreves for klasse D via tale/enhver
 * kanal) er allerede bevist i fase9-home.test.ts/ua1-p1a-dclass-mesh.test.ts -
 * her brukes derfor en OWNER SOVEREIGN-identitet (ingen delegation_id, eier-
 * tenant i PolicyGateway sin authority-konfig) slik at hver test isolert kan
 * bevise preflight/readback-beviset uten å måtte generere en ny signert
 * godkjenning per scenario. D-534 (b) (JARVIS-142): handlingene har i tillegg
 * eierens step-up, så identiteten er en ENHETSSIGNERT økt (step-up-avslagene
 * selv bevises i wpsys9-legacy-home-step-up.test.ts).
 */

let PORT = 0;
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;

let epg: InstanceType<typeof EmbeddedPostgres>;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let policy: PolicyGateway;

const ownerIdentity: IdentityContext = {
  person_id: "person-tobias",
  tenant_id: "tenant-a",
  memory_space_id: "home",
  session_id: "sess-ha-critical",
  device_id: "dev-pc",
  channel: "api",
  auth_strength: "signed"
};

const secrets: SecretProvider = { name: "test", async get() { return "ha-token"; } };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pgha-"));
  const leasedPostgres = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  epg = leasedPostgres.postgres;
  PORT = leasedPostgres.port;
  stopEmbeddedPostgres = leasedPostgres.stop;
  await epg.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: PORT, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_test LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_test");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-a','Tobias','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-tobias','Tobias');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-tobias','tenant-a');
  `);
  appPool = createPool({ host: "127.0.0.1", port: PORT, database: "jarvis_test", user: "jarvis_test", password: "pw2" });
  const devices = new InMemoryDeviceRegistry();
  policy = new PolicyGateway({
    devices,
    nonces: new PgApprovalStore(appPool),
    killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-tobias", owner_tenants: ["tenant-a"] }
  });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stopEmbeddedPostgres?.();
}, 120_000);

/**
 * HA-realistisk fake-transport: modellerer det ekte `read_state`/`lock_set`/
 * `alarm_set`-handlingskontraktet (INTEGRATIONS.md §5) med egen tilstand per
 * lås-entity og per alarmsone (site_id:room_id), og lar hvert test-scenario
 * simulere et feilpunkt UAVHENGIG (kun preflight, kun mutasjon, kun readback)
 * - noe den delte `FakeTransport` i `integrations.ts` (én global `failWith`
 * som feiler ALLE kall) ikke kan skille mellom. `strictEntityCheck` modellerer
 * hvordan en ekte HA-instans oppfører seg for en ukjent entity/sone: kaster
 * (404/ukjent entity) i stedet for å stille returnere en tom/default-tilstand.
 */
class HaScenarioTransport implements ToolTransport {
  calls: Array<{ action: string; parameters: Record<string, JsonValue> }> = [];
  private readonly locks: Map<string, boolean>;
  private readonly alarms: Map<string, boolean>;
  // Q-34 P2-oppfølging: PER SYKLUS (preflight -> mutasjon -> readback), ikke
  // en engangs-flagg - ellers ville en transport GJENBRUKT på tvers av FLERE
  // `gateway.execute()`-kall (nødvendig for å teste idempotens-replay, se
  // beskrivelse G under) feilklassifisert en SENERE preflight som en readback.
  private awaitingReadback = false;

  constructor(
    private readonly opts: {
      knownLocks?: Record<string, boolean>;
      knownAlarms?: Record<string, boolean>;
      strictEntityCheck?: boolean;
      failPreflight?: boolean;
      failMutation?: boolean;
      failReadback?: boolean;
      /** Q-34 P1-oppfølging: kommandoen returnerer suksess, men ENHETEN endret seg faktisk aldri - simulerer en reell "silent failure" på enhets-siden. */
      mutationSilentlyIneffective?: boolean;
    } = {}
  ) {
    this.locks = new Map(Object.entries(opts.knownLocks ?? {}));
    this.alarms = new Map(Object.entries(opts.knownAlarms ?? {}));
  }

  async invoke(action: string, parameters: Record<string, JsonValue>): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls.push({ action, parameters });

    if (action === "read_state") {
      const isPreflight = !this.awaitingReadback;
      if (!isPreflight) this.awaitingReadback = false; // konsumer syklusen uansett utfall under
      if (isPreflight && this.opts.failPreflight) {
        throw new Error("ha_device_offline");
      }
      if (!isPreflight && this.opts.failReadback) {
        throw new Error("ha_unreachable_after_command");
      }
      const entity = parameters["entity"];
      if (typeof entity === "string") {
        const locked = this.locks.get(entity);
        if (locked === undefined) {
          if (this.opts.strictEntityCheck) throw new Error(`no_such_entity:${entity}`);
          return { data: null };
        }
        return { data: { locked } };
      }
      const roomKey = `${String(parameters["site_id"])}:${String(parameters["room_id"])}`;
      const armed = this.alarms.get(roomKey);
      if (armed === undefined) {
        if (this.opts.strictEntityCheck) throw new Error(`no_such_alarm_zone:${roomKey}`);
        return { data: null };
      }
      return { data: { armed } };
    }

    if (action === "lock_set") {
      this.awaitingReadback = true;
      if (this.opts.failMutation) throw new Error("ha_lock_command_rejected");
      const entity = parameters["entity"] as string;
      const locked = parameters["locked"] as boolean;
      // Q-34 P1-oppfølging: HA svarer 200/suksess, men enheten lot seg
      // faktisk IKKE kommandere - den registrerte tilstanden endres ALDRI.
      if (!this.opts.mutationSilentlyIneffective) this.locks.set(entity, locked);
      return { external_id: `ha-lock-${entity}` };
    }

    if (action === "alarm_set") {
      this.awaitingReadback = true;
      if (this.opts.failMutation) throw new Error("ha_alarm_command_rejected");
      const roomKey = `${String(parameters["site_id"])}:${String(parameters["room_id"])}`;
      const armed = parameters["armed"] as boolean;
      if (!this.opts.mutationSilentlyIneffective) this.alarms.set(roomKey, armed);
      return { external_id: `ha-alarm-${roomKey}` };
    }

    throw new Error(`unhandled_ha_action:${action}`);
  }
}

function makeGateway(transport: HaScenarioTransport): ToolGateway {
  const gateway = new ToolGateway(appPool, policy, secrets);
  for (const tool of homeAssistantTools(transport)) gateway.register(tool);
  return gateway;
}

async function lastAudit(toolId: string, action: string, type: string): Promise<{ payload: Record<string, unknown> } | undefined> {
  const result = await adminPool.query(
    `SELECT payload FROM audit_events WHERE tool_id = $1 AND action = $2 AND type = $3 ORDER BY at DESC LIMIT 1`,
    [toolId, action, type]
  );
  return result.rows[0] as { payload: Record<string, unknown> } | undefined;
}

describe("A/E: lock_set og alarm_set - vellykket kall leser faktisk før/etter-tilstand", () => {
  it("lock_set: read_state FØR og ETTER, audit har ekte locked-verdier (ikke placeholder)", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true } });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", entity: "lock.ytterdor", locked: false };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters
    });

    expect(result.ok).toBe(true);
    expect(transport.calls.map((c) => c.action)).toEqual(["read_state", "lock_set", "read_state"]);

    const audit = await lastAudit("home-assistant", "lock_set", "tool.executed");
    expect(audit).toBeDefined();
    expect(audit!.payload["before_state"]).toEqual({ locked: true });
    expect(audit!.payload["after_state"]).toEqual({ locked: false });
  });

  it("alarm_set: read_state FØR og ETTER, audit har ekte armed-verdier (ikke placeholder)", async () => {
    const transport = new HaScenarioTransport({ knownAlarms: { "site-hus:rom-gang": false } });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", armed: true };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters
    });

    expect(result.ok).toBe(true);
    expect(transport.calls.map((c) => c.action)).toEqual(["read_state", "alarm_set", "read_state"]);

    const audit = await lastAudit("home-assistant", "alarm_set", "tool.executed");
    expect(audit).toBeDefined();
    expect(audit!.payload["before_state"]).toEqual({ armed: false });
    expect(audit!.payload["after_state"]).toEqual({ armed: true });
  });
});

describe("B/E: preflight-feil (HA offline) → fail-closed, INGEN kommando sendt", () => {
  it("lock_set: read_state feiler FØR → DENY, lock_set-handleren ble aldri kalt", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true }, failPreflight: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", entity: "lock.ytterdor", locked: false };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/^preflight_failed:/);
    expect(transport.calls.filter((c) => c.action === "lock_set")).toHaveLength(0);
  });

  it("alarm_set: read_state feiler FØR → DENY, alarm_set-handleren ble aldri kalt", async () => {
    const transport = new HaScenarioTransport({ knownAlarms: { "site-hus:rom-gang": false }, failPreflight: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", armed: true };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/^preflight_failed:/);
    expect(transport.calls.filter((c) => c.action === "alarm_set")).toHaveLength(0);
  });
});

describe("C/E: mutasjonskallet feiler → ok:false umiddelbart + tool.failed-audit, aldri stille svelget", () => {
  it("lock_set: HA returnerer feil på selve lås-kommandoen", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true }, failMutation: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", entity: "lock.ytterdor", locked: false };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/^tool_failed:/);
    const audit = await lastAudit("home-assistant", "lock_set", "tool.failed");
    expect(audit).toBeDefined();
    expect(audit!.payload["credential_ref"]).toBe("JARVIS_HA_TOKEN");
  });

  it("alarm_set: HA returnerer feil på selve alarm-kommandoen", async () => {
    const transport = new HaScenarioTransport({ knownAlarms: { "site-hus:rom-gang": false }, failMutation: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", armed: true };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/^tool_failed:/);
    const audit = await lastAudit("home-assistant", "alarm_set", "tool.failed");
    expect(audit).toBeDefined();
  });
});

describe("D/E: Q-34 P1-oppfølging (uavhengig arkitektkontroll av PR #82) - postcondition_predicate: uleselig/manglende/FEIL etter-tilstand rapporteres ALDRI ok:true", () => {
  it("lock_set: mutasjonskallet lyktes, men post-lesing FEILER (HA blir utilgjengelig rett etter) → ok:false, before_state bevart for recovery, connector degradert", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true }, failReadback: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", entity: "lock.ytterdor", locked: false };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters
    });

    // Mutasjonskallet gikk faktisk gjennom (kommandoen ER sendt) - men det
    // KAN IKKE bekreftes at døren faktisk låste seg, og det skal ALDRI
    // rapporteres som en bekreftet suksess:
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe("postcondition_unverified:readback_failed");
    expect(transport.calls.map((c) => c.action)).toEqual(["read_state", "lock_set", "read_state"]);
    expect(gateway.health.get("home-assistant")?.state).toBe("degraded");

    // EGEN audit-type - ALDRI "tool.executed" for et uverifisert utfall:
    const unverified = await lastAudit("home-assistant", "lock_set", "tool.postcondition_unverified");
    expect(unverified).toBeDefined();
    // before_state er BEVART UENDRET - recovery-tooling må fortsatt se den:
    expect(unverified!.payload["before_state"]).toEqual({ locked: true });
    expect(unverified!.payload["after_state"]).toBeNull();
  });

  it("lock_set: mutasjonskallet lyktes OG post-lesing lykkes, men viser en ANNEN verdi enn kommandert (silent device-side failure) → ok:false postcondition_mismatch", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true }, mutationSilentlyIneffective: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", entity: "lock.ytterdor", locked: false };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe("postcondition_mismatch");
    const unverified = await lastAudit("home-assistant", "lock_set", "tool.postcondition_unverified");
    expect(unverified).toBeDefined();
    expect(unverified!.payload["before_state"]).toEqual({ locked: true });
    // Etter-tilstanden ER lest (ingen feil) - den viser bare fortsatt den
    // GAMLE, uendrede verdien, ikke den kommanderte:
    expect(unverified!.payload["after_state"]).toEqual({ locked: true });
  });

  it("alarm_set: post-lesing feiler → samme lukking (ok:false, before_state bevart)", async () => {
    const transport = new HaScenarioTransport({ knownAlarms: { "site-hus:rom-gang": false }, failReadback: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", armed: true };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe("postcondition_unverified:readback_failed");
    const unverified = await lastAudit("home-assistant", "alarm_set", "tool.postcondition_unverified");
    expect(unverified).toBeDefined();
    expect(unverified!.payload["before_state"]).toEqual({ armed: false });
    expect(unverified!.payload["after_state"]).toBeNull();
  });

  it("alarm_set: mutasjonen lykkes, men enheten forblir uendret (silent failure) → ok:false postcondition_mismatch", async () => {
    const transport = new HaScenarioTransport({ knownAlarms: { "site-hus:rom-gang": false }, mutationSilentlyIneffective: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", armed: true };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe("postcondition_mismatch");
  });
});

describe("G: Q-34 P2-oppfølging (uavhengig arkitektkontroll av PR #82, EXACT_HEAD_SHA 91b0168) - en retry med SAMME idempotency_key ETTER en uverifisert postcondition gir ALDRI en tilfeldig ok:true", () => {
  it("lock_set: FØRSTE kall muterer, men readback feiler; ANDRE kall med SAMME idempotency_key kaller ALDRI lock_set på nytt, og gir det NØYAKTIG samme ok:false - aldri en tilfeldig dedupe-suksess", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true }, failReadback: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", entity: "lock.ytterdor", locked: false };
    const key = `q34-replay-lock-${randomUUID()}`;

    const first = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters, idempotency_key: key
    });
    expect(first.ok).toBe(false);
    expect((first as { reason: string }).reason).toBe("postcondition_unverified:readback_failed");
    expect(transport.calls.filter((c) => c.action === "lock_set")).toHaveLength(1);

    // ANDRE kall med SAMME nøkkel - før fiksen ville dette truffet den
    // gamle dedupe-grenen (status var lagret som 'succeeded' uansett) og
    // returnert et FALSKT ok:true UTEN å lese noe på nytt.
    const second = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters, idempotency_key: key
    });
    expect(second.ok).toBe(false);
    expect((second as { reason: string }).reason).toBe("postcondition_unverified:readback_failed");
    // INGEN ny mutasjon ble utløst - fortsatt bare ÉN lock_set totalt:
    expect(transport.calls.filter((c) => c.action === "lock_set")).toHaveLength(1);

    const replay = await lastAudit("home-assistant", "lock_set", "tool.postcondition_unverified");
    expect(replay).toBeDefined();
    expect(replay!.payload["replayed"]).toBe(true);
    expect(replay!.payload["reason"]).toBe("postcondition_unverified:readback_failed");
  });

  it("alarm_set: FØRSTE kall muterer men ENHETEN forblir uendret (mismatch); ANDRE kall med SAMME nøkkel gir det SAMME postcondition_mismatch, ALDRI en ny alarm_set", async () => {
    const transport = new HaScenarioTransport({ knownAlarms: { "site-hus:rom-gang": false }, mutationSilentlyIneffective: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", armed: true };
    const key = `q34-replay-alarm-${randomUUID()}`;

    const first = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters, idempotency_key: key
    });
    expect(first.ok).toBe(false);
    expect((first as { reason: string }).reason).toBe("postcondition_mismatch");
    expect(transport.calls.filter((c) => c.action === "alarm_set")).toHaveLength(1);

    const second = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters, idempotency_key: key
    });
    expect(second.ok).toBe(false);
    expect((second as { reason: string }).reason).toBe("postcondition_mismatch");
    expect(transport.calls.filter((c) => c.action === "alarm_set")).toHaveLength(1);
  });

  it("lock_set: en VELLYKKET (verifisert) kall dedupliserer FORTSATT normalt ved retry - denne fiksen svekker IKKE den eksisterende idempotens-garantien for ekte suksess", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true } });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-gang", entity: "lock.ytterdor", locked: false };
    const key = `q34-replay-success-${randomUUID()}`;

    const first = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters, idempotency_key: key
    });
    expect(first.ok).toBe(true);

    const second = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters, idempotency_key: key
    });
    expect(second.ok).toBe(true);
    expect((second as { deduplicated: boolean }).deduplicated).toBe(true);
    expect(transport.calls.filter((c) => c.action === "lock_set")).toHaveLength(1);
  });
});

describe("F: mål-validering (entity/rom som ikke finnes) - Q-34 lukket: gatewayen har nå sin EGEN uavhengige mål-eksistenskontroll", () => {
  it("STRENG transport (som en ekte HA som feiler på ukjent entity ville gjort): preflight feiler → fail-closed, INGEN kommando sendt", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true }, strictEntityCheck: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-ukjent", entity: "lock.finnes-ikke", locked: false };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/^preflight_failed:/);
    expect(transport.calls.filter((c) => c.action === "lock_set")).toHaveLength(0);
  });

  it("STRENG transport, alarm_set mot ukjent sone: preflight feiler → fail-closed", async () => {
    const transport = new HaScenarioTransport({ knownAlarms: { "site-hus:rom-gang": false }, strictEntityCheck: true });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-ukjent", armed: true };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/^preflight_failed:/);
    expect(transport.calls.filter((c) => c.action === "alarm_set")).toHaveLength(0);
  });

  /**
   * Q-34 (funnet 2026-09-09, D-130; lukket her): verken `home-assistant.ts`
   * sitt input-skjema (kun `z.string()` for `entity`/`room_id` - typekontroll,
   * ikke eksistenskontroll) eller `ToolGateway.execute()` gjorde tidligere
   * noen EGEN sjekk av at `entity`/`room_id` faktisk finnes - fail-closed for
   * et ukjent mål virket KUN fordi preflight-`read_state`-kallet kastet.
   * `lock_set`/`alarm_set` har nå `preflight_requires_target: true`
   * (home-assistant.ts), så gatewayen selv (gateway.ts) avviser et
   * preflight-svar som lykkes med `data: null` - UAVHENGIG av om transporten
   * er streng (kaster) eller lempelig (svarer stille null). Testen under
   * beviser nettopp DEN tidligere lempelige transporten - som tidligere lot
   * mutasjonen lykkes - nå blir avvist AV GATEWAYEN, ikke bare av en
   * tilfeldigvis streng transport.
   */
  it("LEMPELIG transport (Q-34, nå lukket): ukjent entity/rom → gatewayen selv avviser, mutasjonen kalles ALDRI", async () => {
    const transport = new HaScenarioTransport({ knownLocks: { "lock.ytterdor": true }, strictEntityCheck: false });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-ukjent", entity: "lock.finnes-ikke", locked: false };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "lock_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe("preflight_target_not_found");
    // KUN preflight ble kalt - mutasjonen (lock_set) ble aldri nådd, og
    // dermed heller ingen readback-kall.
    expect(transport.calls.map((c) => c.action)).toEqual(["read_state"]);
  });

  it("LEMPELIG transport, alarm_set mot ukjent sone: samme lukking", async () => {
    const transport = new HaScenarioTransport({ knownAlarms: { "site-hus:rom-gang": false }, strictEntityCheck: false });
    const gateway = makeGateway(transport);
    const parameters = { site_id: "site-hus", room_id: "rom-ukjent", armed: true };

    const result = await gateway.execute({
      identity: ownerIdentity, tool_id: "home-assistant", action: "alarm_set", parameters
    });

    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe("preflight_target_not_found");
    expect(transport.calls.map((c) => c.action)).toEqual(["read_state"]);
  });
});
