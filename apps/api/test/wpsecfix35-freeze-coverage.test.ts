import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { PROVIDER_CREDENTIAL_REFS as COMMS_PROVIDER_CREDENTIAL_REFS, commsToolDefinitions } from "@jarvis/comms";
import { SweepFailureCollector, type IdentityContext, type JsonValue } from "@jarvis/contracts";
import { ControlCenterRegistry, type ControlCenterReport } from "@jarvis/executive";
import {
  FinanceReconciliationService, FinanceService, NeonomicsFinanceTransport, runFinanceReconciliationForAllTenants, runNeonomicsSweepForAllTenants, runStripePaymentSyncForAllTenants,
  runVippsPaymentSyncForAllTenants, runWallesterSweepForAllTenants, sweepFreezeGate, type FinanceSweepConnector, type FikenPostingListing
} from "@jarvis/finance";
import { KillSwitch, OwnerControls, type PolicyGateway } from "@jarvis/policy";
import {
  CONNECTOR_REGISTRY, FINANCE_PROVIDER_CREDENTIAL_REFS, FREEZE_COVERAGE_EXCEPTIONS, TelegramCommandPoller, ToolGateway, connectorFreezeForms, revocationAwareSecrets, withFreezeCoverage,
  type ConnectorDefinition, type TelegramPollFailure, type ToolDefinition, type ToolTransport
} from "@jarvis/tool-gateway";
import { CONNECTOR_FREEZE_READ_TIMEOUT_MS, CONNECTOR_FREEZE_SERVER_TIMEOUT_MS, connectorFrozenCheck } from "../src/connector-freeze.ts";
import { createIntegrationCenter } from "../src/control-center/integration.ts";
import { createFreezeTargetResolver, ownerControlTargetResolvers } from "../src/owner-control-targets.ts";
import { createOwnerControlsService } from "../src/provider-pause.ts";
import { createVisionPollerGuard } from "../src/vision-runtime.ts";
import { createWatchdogAlertSink } from "../src/watchdog-alert-sink.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";
import { ScriptedPool } from "./support/scripted-pool.ts";

/**
 * Eierens frys av en tilkobling dekker ALLE handlinger for tilkoblingen. Kravet testes mot det ekte verktøyregisteret og det ekte connector-registeret (begge leses ved kjøring, ingen navneliste som kan bli foreldet):
 * eieren fryser via den ekte tjenesten og målvurderingen, og hver handling kjøres gjennom den ekte ToolGateway mot ekte Postgres. Bare leverandørgrensen er byttet ut (en tellende transport).
 * I tillegg: hva en frys LAGRER er uendret, vakter som feiler når en ny referanse/resolver/lokal handling ikke er klassifisert, og veiene utenom gatewayen (finans-sveip, Telegram-polling, nødvarsel).
 */
const OWNER = "person-owner";
const TENANT = "tenant-a";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "home", session_id: "sess-secfix35", device_id: "dev-pc", channel: "web", auth_strength: "signed" };
const universe = productionClassCUniverse();
const catalog = { tools: () => universe, env: {} as NodeJS.ProcessEnv };
const resolver = createFreezeTargetResolver(catalog);
const allowAll = { authorize: async () => ({ decision: "ALLOW", reason: "test_allow_all", decision_id: "dec-secfix35" }) } as unknown as PolicyGateway;
const passthroughSchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];

const FREEZABLE: readonly ConnectorDefinition[] = CONNECTOR_REGISTRY.filter((c) => c.category !== "backlog" && c.category !== "backlog_d64_gate" && c.category !== "model_provider");
const refsOf = (c: ConnectorDefinition): Set<string> => new Set([...c.credential_refs, ...(c.optional_credential_refs ?? [])]);
const CONNECTOR_REFS = new Set(FREEZABLE.flatMap((c) => [...refsOf(c)]));

/** Referanser en `credential_ref_resolver` kan gi. En NY definisjon med resolver får klassifiseringsvakten til å feile til den er ført opp her. */
function resolvedRefs(def: ToolDefinition): readonly string[] | null {
  const comms = Object.values(COMMS_PROVIDER_CREDENTIAL_REFS);
  if (def.tool_id === "comms") return comms;
  if (def.tool_id === "telephony" && def.action === "place_call") return [COMMS_PROVIDER_CREDENTIAL_REFS.twilio, COMMS_PROVIDER_CREDENTIAL_REFS.telnyx];
  if (def.tool_id === "finance" && def.action === "submit_payment_intent") return Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS);
  return null;
}

const label = (d: { tool_id: string; action: string }): string => `${d.tool_id}.${d.action}`;
const excepted = new Set(FREEZE_COVERAGE_EXCEPTIONS.map(label));

/** KRAVET (uavhengig av implementasjonen): en connector-frys stopper hver handling som bruker en av connectorens refs. En delt referanse (Google) følger connectoren hvis verktøy handlingen ligger under, ellers alle. */
function mustStop(connector: ConnectorDefinition, def: ToolDefinition, ref: string): boolean {
  if (excepted.has(label(def)) || !refsOf(connector).has(ref)) return false;
  const owners = FREEZABLE.filter((c) => refsOf(c).has(ref) && c.live_test?.tool_id === def.tool_id);
  return owners.length === 0 || owners.includes(connector);
}

class Counting implements ToolTransport {
  calls = 0;
  async invoke(): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls += 1;
    return { data: { ok: true } };
  }
}

interface Probe { def: ToolDefinition; ref: string; transport: Counting; gateway?: ToolGateway }

/** Gatewayens andre stoppsted: kontrollen rett før leverandørkallet (kjøres for klasse D og klasse C med pipeline). Testen spør den direkte, for alle handlinger. */
type LateCheck = { liveControlDenial(toolId: string, def: ToolDefinition, credentialRef: string, selfRecovery: boolean): Promise<string | null> };
const lateDenial = (p: Probe): Promise<string | null> => (gatewayFor(p) as unknown as LateCheck).liveControlDenial(p.def.tool_id, p.def, p.ref, false);

/** En klon av produksjonsdefinisjonen der kun leverandørgrensen, skjemaet, rate-grensen og referanseoppløsningen er byttet. Stoppkontrollene (inkl. `connector_ids_for`) er de ekte. */
function probe(def: ToolDefinition, ref: string): Probe {
  const rest: Record<string, unknown> = { ...def };
  delete rest["parameterAuthorizer"];
  const transport = new Counting();
  const clone = {
    ...rest, input_schema: passthroughSchema, transport, rate_limit_per_minute: 1_000_000, credential_ref: def.credential_ref_resolver !== undefined ? def.credential_ref : ref,
    ...(def.credential_ref_resolver !== undefined ? { credential_ref_resolver: async () => ref } : {})
  } as unknown as ToolDefinition;
  return { def: clone, ref, transport };
}

/** Alle (handling, referanse) der referansen tilhører en connector, pluss de øvrige referansene resolverne kan gi. */
function vendorProbes(): Probe[] {
  return universe.flatMap((def) => {
    const refs = def.credential_ref_resolver !== undefined ? (resolvedRefs(def) ?? []) : [def.credential_ref];
    return refs.filter((ref) => def.credential_ref_resolver !== undefined || CONNECTOR_REFS.has(ref)).map((ref) => probe(def, ref));
  });
}

let db: H0Db;
let controls: OwnerControls;
let service: ReturnType<typeof createOwnerControlsService>;
let counter = 0;
const base = { name: "test-base", get: async () => "base-value-for-test" };

function gatewayFor(p: Probe): ToolGateway {
  if (p.gateway === undefined) {
    p.gateway = new ToolGateway(db.appPool, allowAll, revocationAwareSecrets(base, controls, { exemptRefs: [BUSINESS_INTERNAL_CREDENTIAL_REF] }), controls);
    p.gateway.register(p.def);
  }
  return p.gateway;
}

async function run(p: Probe): Promise<{ reached: boolean; reason: string | null }> {
  const before = p.transport.calls;
  const result = await gatewayFor(p).execute({ identity, tool_id: p.def.tool_id, action: p.def.action, parameters: {}, idempotency_key: `k-secfix35-${(counter += 1)}` });
  return { reached: p.transport.calls > before, reason: result.ok ? null : result.reason };
}

/** Kjører `body` mens eieren har frosset `connectorId` via den ekte tjenesten; opphever alltid etterpå. */
async function whileFrozen<T>(connectorId: string, body: (stored: string[]) => Promise<T>): Promise<T> {
  const { frozen_targets } = await service.freezeConnector(connectorId, "secfix35", OWNER);
  try {
    return await body(frozen_targets);
  } finally {
    await service.unfreezeConnector(connectorId, OWNER);
  }
}

let probes: Probe[];

beforeAll(async () => {
  db = await startH0Db("secfix35");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  const killSwitch = new KillSwitch(db.appPool);
  controls = new OwnerControls(killSwitch, db.appPool, { owner_person_id: OWNER });
  service = createOwnerControlsService(killSwitch, controls, undefined, ownerControlTargetResolvers(catalog));
  probes = vendorProbes();
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("frys av en tilkobling dekker alle handlinger for tilkoblingen (ekte målvurdering, gateway og database)", () => {
  it("positiv kontroll: uten frys når hver leverandørhandling leverandørgrensen", async () => {
    const unreachable: string[] = [];
    for (const p of probes) {
      const outcome = await run(p);
      if (!outcome.reached) unreachable.push(`${label(p.def)}[${p.ref}]:${outcome.reason}`);
    }
    expect(unreachable).toEqual([]);
    expect(probes.length).toBeGreaterThan(200);
  }, 600_000);

  it("hver frysbare connector stopper hver handling som bruker den (avviket listes per connector)", async () => {
    const uncovered: string[] = [];
    const empty: string[] = [];
    let stopped = 0;
    for (const connector of FREEZABLE) {
      const expected = probes.filter((p) => mustStop(connector, p.def, p.ref));
      if (expected.length === 0) {
        empty.push(connector.id);
        continue;
      }
      await whileFrozen(connector.id, async () => {
        for (const p of expected) {
          const outcome = await run(p);
          const late = await lateDenial(p);
          if (outcome.reached || outcome.reason !== "connector_frozen") uncovered.push(`${connector.id}: ${label(p.def)}[${p.ref}] ${outcome.reason ?? "nådde leverandøren"}`);
          else if (late !== "connector_frozen") uncovered.push(`${connector.id}: ${label(p.def)}[${p.ref}] kontrollen før leverandørkallet: ${late ?? "slapp gjennom"}`);
          else stopped += 1;
        }
      });
    }
    expect(uncovered).toEqual([]);
    expect(empty, "en connector uten én eneste handling: legg den til her med en begrunnelse, ellers mangler koblingen").toEqual([]);
    expect(stopped).toBeGreaterThan(200);
  }, 600_000);

  it("stopper ikke mer enn kravet: blokkert = handlingene kravet navngir, pluss det en lagret verktøy-id og definisjonens egen erklæring alt ga", async () => {
    const all = universe.flatMap((def) => (def.credential_ref_resolver !== undefined ? (resolvedRefs(def) ?? []) : [def.credential_ref]).map((ref) => ({ def, ref })));
    const extra: string[] = [];
    for (const connector of FREEZABLE) {
      const resolved = resolver(connector.id);
      if (!resolved.ok) continue;
      const stored = new Set(resolved.targets);
      for (const { def, ref } of all) {
        const blocked = stored.has(def.tool_id) || (def.connector_ids_for?.(ref) ?? []).some((id) => stored.has(id));
        const before = stored.has(def.tool_id) || (def.declared_connector_ids_for?.(ref) ?? []).some((id) => stored.has(id));
        if (blocked && !before && !mustStop(connector, def, ref)) extra.push(`${connector.id}: ${label(def)}[${ref}]`);
      }
    }
    expect(extra).toEqual([]);
  });

  it("delt Google-token: kalender-frys stopper ikke Drive, og Drive-frys stopper ikke kalender", async () => {
    const pick = (tool: string): Probe => probes.find((p) => p.def.tool_id === tool) as Probe;
    await whileFrozen("google_calendar", async () => {
      expect((await run(pick("calendar"))).reached).toBe(false);
      expect((await run(pick("drive"))).reached).toBe(true);
    });
    await whileFrozen("google_drive", async () => {
      expect((await run(pick("drive"))).reached).toBe(false);
      expect((await run(pick("calendar"))).reached).toBe(true);
    });
  });

  it("støtteverktøyet (svar på e-post) følger e-post-frysen, og lokale handlinger i finans går videre under en Fiken-frys", async () => {
    const reply = probes.find((p) => label(p.def) === "support.reply") as Probe;
    const local = probe(universe.find((d) => label(d) === "finance.create_payment_intent") as ToolDefinition, BUSINESS_INTERNAL_CREDENTIAL_REF);
    await whileFrozen("gmail", async () => {
      expect(await run(reply)).toEqual({ reached: false, reason: "connector_frozen" });
    });
    await whileFrozen("fiken", async () => {
      expect((await run(local)).reached).toBe(true);
    });
  });
});

describe("plattformer uten eget register-oppslag: verktøy-id-en eller erklæringen dekker plattformens referanse", () => {
  const PLATFORMS: ReadonlyArray<readonly [string, string]> = [
    ["googleads", "JARVIS_GOOGLE_ADS_REFRESH_TOKEN"], ["metaads", "JARVIS_META_ADS_ACCESS_TOKEN"], ["car", "JARVIS_PERSONAL_CAR_CREDENTIAL"]
  ];

  it("de utledede id-ene utenfor registeret er nøyaktig disse (en ny må vurderes)", () => {
    const refs = new Set(universe.flatMap((d) => (d.credential_ref_resolver !== undefined ? (resolvedRefs(d) ?? []) : [d.credential_ref])));
    const derived = new Set(universe.flatMap((d) => [...refs].flatMap((ref) => d.declared_connector_ids_for?.(ref) ?? [])));
    const registryIds = new Set(CONNECTOR_REGISTRY.map((c) => c.id));
    expect([...derived].filter((id) => !registryIds.has(id)).sort()).toEqual(PLATFORMS.map(([id]) => id).sort());
  });

  it("frys av hver stopper hver handling på plattformens referanse, uansett verktøy", async () => {
    for (const [id, ref] of PLATFORMS) {
      const members = universe.filter((d) => d.credential_ref === ref).map((d) => probe(d, ref));
      expect(members.length, id).toBeGreaterThan(0);
      await whileFrozen(id, async () => {
        for (const p of members) expect(await run(p), `${id}: ${label(p.def)}`).toEqual({ reached: false, reason: "connector_frozen" });
      });
    }
  }, 120_000);
});

describe("hva en frys lagrer er uendret av dekningen", () => {
  const withoutCoverage = universe.map((d) => {
    const rest: Record<string, unknown> = { ...d };
    delete rest["declared_connector_ids_for"];
    return { ...rest, connector_ids_for: d.declared_connector_ids_for } as unknown as ToolDefinition;
  });
  const before = createFreezeTargetResolver({ tools: () => withoutCoverage, env: {} });

  it("målvurderingen gir samme svar for hver connector-id, verktøy-id og ukjent id", () => {
    const ids = new Set([...CONNECTOR_REGISTRY.map((c) => c.id), ...universe.map((d) => d.tool_id), "googleads", "metaads", "car", "git", "model:anthropic", "finnes_ikke"]);
    for (const id of ids) expect(resolver(id), id).toEqual(before(id));
  });

  it("festede eksempler: e-post lagres som verktøy-id-en, leverandør-id-en for finans lagres som før", () => {
    const targets = (id: string): readonly string[] => {
      const r = resolver(id);
      return r.ok ? r.targets : [];
    };
    expect(targets("gmail")).toEqual(["email"]);
    expect(targets("stripe")).toEqual(["stripe"]);
    expect(targets("vipps")).toEqual(["vipps"]);
    expect(targets("home_assistant")).toEqual(["home_assistant", "home-assistant"]);
  });

  it("formene en frys kan være lagret under: register-id og verktøy-id", () => {
    expect(connectorFreezeForms("gmail")).toEqual(["gmail", "email"]);
    expect(connectorFreezeForms("stripe")).toEqual(["stripe", "finance_stripe"]);
    expect(connectorFreezeForms("fiken")).toEqual(["fiken", "finance"]);
    expect(connectorFreezeForms("telegram")).toEqual(["telegram"]);
    expect(connectorFreezeForms("finnes_ikke")).toEqual(["finnes_ikke"]);
  });
});

describe("dekningen utledes av registeret, ikke av en navneliste", () => {
  const synthetic = (over: Partial<ToolDefinition>): ToolDefinition => ({ tool_id: "nytt_verktoy", action: "ny_handling", credential_ref: "JARVIS_STRIPE_SECRET_KEY", ...over }) as ToolDefinition;
  const idsFor = (def: ToolDefinition, ref: string): readonly string[] => withFreezeCoverage([def])[0]?.connector_ids_for?.(ref) ?? [];

  it("en helt ny handling med en connectors referanse dekkes av begge formene uten å bli nevnt noe sted", () => {
    expect(idsFor(synthetic({}), "JARVIS_STRIPE_SECRET_KEY")).toEqual(["stripe", "finance_stripe"]);
    expect(idsFor(synthetic({ credential_ref: "JARVIS_EMAIL_TOKEN" }), "JARVIS_EMAIL_TOKEN")).toEqual(["gmail", "email"]);
  });

  it("en resolver-handling uten egen erklæring dekkes for hver referanse den kan løses til; uten resolver kun den statiske", () => {
    const resolving = synthetic({ credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN", credential_ref_resolver: async () => "JARVIS_VIPPS_CLIENT_SECRET" });
    expect(idsFor(resolving, "JARVIS_VIPPS_CLIENT_SECRET")).toEqual(["vipps", "finance_vipps"]);
    expect(idsFor(synthetic({}), "JARVIS_VIPPS_CLIENT_SECRET")).toEqual([]);
  });

  it("det definisjonen selv erklærer beholdes, og dekningen kan legges på to ganger uten å dobles", () => {
    const declared = synthetic({ connector_ids_for: () => ["eget_mal"] });
    const twice = withFreezeCoverage(withFreezeCoverage([declared]))[0] as ToolDefinition;
    expect(twice.connector_ids_for?.("JARVIS_STRIPE_SECRET_KEY")).toEqual(["eget_mal", "stripe", "finance_stripe"]);
    expect(twice.declared_connector_ids_for?.("JARVIS_STRIPE_SECRET_KEY")).toEqual(["eget_mal"]);
  });
});

describe("klassifiseringsvakter: en ny leverandørhandling kan ikke komme til uten å bli vurdert", () => {
  /** Hver referanse uten egen connector, med hvorfor en connector-frys ikke gjelder den. En ny referanse (eller en som forsvinner) får testen til å feile. */
  const NON_CONNECTOR_REFS: Readonly<Record<string, string>> = {
    JARVIS_BUSINESS_INTERNAL_TOKEN: "intern referanse, ingen leverandør",
    JARVIS_COMMS_OWNER_BINDING: "comms: leverandøren løses per konto (resolvedRefs)",
    JARVIS_GOOGLE_CONTACTS_TOKEN: "comms-kontakter: ingen frysbar connector, kun verktøyfrys av comms",
    JARVIS_GOOGLE_ADS_REFRESH_TOKEN: "googleads og growth_googleads (erklæringen)",
    JARVIS_META_ADS_ACCESS_TOKEN: "metaads og growth_metaads (erklæringen)",
    JARVIS_GOOGLE_ANALYTICS_REFRESH_TOKEN: "kun verktøy-id growth_ga4",
    JARVIS_GOOGLE_BUSINESS_PROFILE_REFRESH_TOKEN: "kun verktøy-id growth_gbp",
    JARVIS_GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN: "kun verktøy-id growth_searchconsole",
    JARVIS_LINKEDIN_ACCESS_TOKEN: "kun verktøy-id growth_linkedin",
    JARVIS_TIKTOK_ACCESS_TOKEN: "kun verktøy-id growth_tiktok",
    JARVIS_YOUTUBE_REFRESH_TOKEN: "kun verktøy-id growth_youtube",
    JARVIS_GOOGLE_CLOUD_REFRESH_TOKEN: "infrastruktur: kun verktøy-id gce",
    JARVIS_PERSONAL_CAR_CREDENTIAL: "verktøy-id car",
    JARVIS_DOCKER_BIN: "infrastruktur: kun verktøy-id docker",
    JARVIS_POSTGRES_OPS_URL: "infrastruktur: kun verktøy-id postgres_ops",
    INFISICAL_CLIENT_SECRET: "infrastruktur: kun verktøy-id infisical",
    LANGFUSE_SECRET_KEY: "infrastruktur: kun verktøy-id langfuse"
  };

  it("hver referanse et verktøy bruker tilhører en connector eller er begrunnet unntatt", () => {
    const used = new Set(universe.map((d) => d.credential_ref));
    expect([...used].filter((ref) => !CONNECTOR_REFS.has(ref)).sort()).toEqual(Object.keys(NON_CONNECTOR_REFS).sort());
  });

  it("hver definisjon med resolver er klassifisert", () => {
    expect(universe.filter((d) => d.credential_ref_resolver !== undefined && resolvedRefs(d) === null).map(label)).toEqual([]);
  });

  /** Handlinger i et connector-verktøy som bruker en ANNEN referanse enn connectorens: de er lokale (ingen leverandørkall). En ny en må vurderes: kaller den leverandøren, skal den bruke connectorens referanse. */
  const LOCAL_ACTIONS: Readonly<Record<string, string>> = {
    finance: "bind_vendor_provider cancel_payment_intent check_submit_payment_intent create_payment_intent create_vendor disable_kill_switch enable_kill_switch get_kill_switch get_payment_intent get_reconciliation_status list_payment_intents list_vendor_bindings list_vendors reconcile_payment_intent revoke_vendor_provider_binding settle_payment_intent",
    finance_neonomics: "get_consent list_balances list_bank_accounts list_bank_transactions list_consents reconcile_bank_transactions run_bank_anomaly_detection run_provider_anomaly_detection",
    finance_stripe: "check_submit_refund get_refund get_webhook_event list_refunds request_refund run_provider_anomaly_detection",
    finance_vipps: "check_submit_capture check_submit_refund get_capture get_refund get_webhook_event list_captures list_refunds request_capture request_refund run_provider_anomaly_detection",
    finance_wallester: "create_card get_card get_spend_policy list_authorizations list_card_transactions list_cards reconcile_card_transactions run_card_anomaly_detection"
  };

  it("lokale handlinger i connectorenes verktøy er nøyaktig de vurderte", () => {
    const connectorTools = new Set(FREEZABLE.flatMap((c) => (c.live_test ? [c.live_test.tool_id] : [])));
    const found: Record<string, string[]> = {};
    for (const d of universe) {
      if (!connectorTools.has(d.tool_id) || d.credential_ref_resolver !== undefined || CONNECTOR_REFS.has(d.credential_ref)) continue;
      (found[d.tool_id] ??= []).push(d.action);
    }
    expect(Object.fromEntries(Object.entries(found).map(([tool, actions]) => [tool, actions.sort().join(" ")]))).toEqual(LOCAL_ACTIONS);
  });

  /**
   * `comms` og `telephony` har ingen egen connector: en handling der med den INTERNE referansen og uten resolver påstår at den aldri når en leverandør. Listen er vurdert. En ny handling må vurderes: leser eller endrer den
   * noe hos leverandøren, skal den løse leverandørens referanse.
   */
  const CHANNEL_LOCAL_ACTIONS: Readonly<Record<string, string>> = {
    comms: "authorize_account check_opt_out_target evaluate_call evaluate_send lift_owner_opt_out list_accounts list_contact_conflicts list_inbound list_opt_outs list_outbound meeting_check_target meeting_commitments meeting_confirm_participant meeting_decide_commitment meeting_delete meeting_get meeting_ingest_text meeting_list record_opt_out revoke_account",
    telephony: "cancel_call check_queued_call close_call configure_number correct_caller_match enqueue_call get_call list_calls list_numbers revoke_number"
  };

  it("lokale handlinger i comms og telephony er nøyaktig de vurderte", () => {
    const found = Object.fromEntries(Object.keys(CHANNEL_LOCAL_ACTIONS).map((tool) => [tool, universe
      .filter((d) => d.tool_id === tool && d.credential_ref_resolver === undefined && d.credential_ref === BUSINESS_INTERNAL_CREDENTIAL_REF)
      .map((d) => d.action).sort().join(" ")]));
    expect(found).toEqual(CHANNEL_LOCAL_ACTIONS);
  });

  it("oppslaget av målet (comms.check_message_target) løser leverandørens referanse per konto: en frys av leverandøren stopper det før transporten", async () => {
    const credentials: string[] = [];
    const transport: ToolTransport = { invoke: async (_action, _parameters, credential) => { credentials.push(credential); return { data: null }; } };
    const def = withFreezeCoverage(commsToolDefinitions({ transport, store: { findActiveAccount: async () => ({ provider: "slack" }) } as never }))
      .find((d) => d.action === "check_message_target") as ToolDefinition;
    const gateway = new ToolGateway(db.appPool, allowAll, { name: "per-ref", get: async (ref: string) => `value-of-${ref}` }, controls);
    gateway.register(def);
    const read = () => gateway.execute({
      identity, tool_id: "comms", action: "check_message_target", idempotency_key: `k-secfix35-${(counter += 1)}`,
      parameters: { request_id: "rq-secfix35-0001", channel: "slack", account_ref: "T0SECFIX35", recipient: "C0SECFIX35", target_message_id: "1700000000.000100" }
    });
    await whileFrozen("slack", async () => {
      expect(await read()).toMatchObject({ ok: false, reason: "connector_frozen" });
      expect(credentials).toEqual([]);
    });
    expect(await read()).toMatchObject({ ok: true });
    expect(credentials).toEqual([`value-of-${COMMS_PROVIDER_CREDENTIAL_REFS.slack}`]);
  });
});

describe("det ene unntaket: tilbakekall av samtykke (kun redusert tilgang, ingen leverandørkall)", () => {
  it("unntakslisten er nøyaktig denne", () => {
    expect(FREEZE_COVERAGE_EXCEPTIONS.map(label)).toEqual(["finance_neonomics.revoke_consent"]);
  });

  it("slipper gjennom under frys av connectoren, stoppes av frys av verktøyet", async () => {
    const consent = probe(universe.find((d) => label(d) === "finance_neonomics.revoke_consent") as ToolDefinition, "JARVIS_NEONOMICS_CLIENT_SECRET");
    await whileFrozen("neonomics", async () => {
      expect((await run(consent)).reached).toBe(true);
    });
    await whileFrozen("finance_neonomics", async () => {
      expect(await run(consent)).toEqual({ reached: false, reason: "connector_frozen" });
    });
  });

  it("transporten gjør kun den lokale tilstandsendringen (ingen leverandørkall og ingen andre tjenestekall)", async () => {
    const called: string[] = [];
    const spy = new Proxy({}, {
      get: (_target, name) => async () => {
        called.push(String(name));
        return { consent_id: "c-1" };
      }
    }) as never;
    await new NeonomicsFinanceTransport(spy, spy).invoke("revoke_consent", { tenant_id: TENANT, consent_id: "c-1" });
    expect(called).toEqual(["markConsentState"]);
  });
});

describe("veiene som kaller leverandøren utenom ToolGateway følger samme frys", () => {
  const fakePool = { query: async () => ({ rows: [{ tenant_id: "t-1" }] }) } as unknown as pg.Pool;
  const frozenFor = (...ids: FinanceSweepConnector[]) => async (id: FinanceSweepConnector): Promise<boolean> => ids.includes(id);
  const calls: string[] = [];
  const recorder = <T>(name: string, value: T) => async (): Promise<T> => {
    calls.push(name);
    return value;
  };
  const noSync = { synced: 0, failed: 0 };

  beforeEach(() => {
    calls.length = 0;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  const finance = {
    syncPendingStripePayments: recorder("stripe.sync", { synced: 3, failed: 0 }),
    runProviderAnomalyDetection: recorder("stripe.anomaly", { payment_intent_flags_added: 0, refund_flags_added: 0, flags_cleared: 0 }),
    syncPendingVippsPayments: recorder("vipps.sync", { synced: 2, failed: 0 }),
    runVippsProviderAnomalyDetection: recorder("vipps.anomaly", { payment_intent_flags_added: 0, flags_cleared: 0 })
  } as never;

  it("Stripe- og Vipps-sveipet: frosset hopper over leverandørsynken, men kjører avviksdeteksjonen; uten frys kjøres begge", async () => {
    const failures = new SweepFailureCollector();
    const stripe = await runStripePaymentSyncForAllTenants(fakePool, finance, failures, { connectorFrozen: frozenFor("stripe") });
    const vipps = await runVippsPaymentSyncForAllTenants(fakePool, finance, failures, { connectorFrozen: frozenFor("vipps") });
    expect(calls).toEqual(["stripe.anomaly", "vipps.anomaly"]);
    expect([stripe["t-1"]?.sync, vipps["t-1"]?.sync]).toEqual([noSync, noSync]);
    expect(failures.failures).toEqual([]);
    calls.length = 0;
    await runStripePaymentSyncForAllTenants(fakePool, finance, failures, { connectorFrozen: frozenFor("vipps") });
    await runVippsPaymentSyncForAllTenants(fakePool, finance, failures);
    expect(calls).toEqual(["stripe.sync", "stripe.anomaly", "vipps.sync", "vipps.anomaly"]);
  });

  it("kort-sveipet: frosset rører ingen kort hos leverandøren, men avstemmer og sjekker lokalt", async () => {
    const cards = {
      listCards: recorder("cards.list", [{ card_id: "k1", provider_card_id: "p1" }]),
      syncCardState: recorder("cards.state", undefined), syncAuthorizations: recorder("cards.auth", { inserted: 0, updated: 0 }),
      syncTransactions: recorder("cards.tx", { inserted: 0, corrections_flagged: 0 }),
      reconcileCardTransactions: recorder("cards.reconcile", {}), runCardAnomalyDetection: recorder("cards.anomaly", {})
    } as never;
    await runWallesterSweepForAllTenants(fakePool, cards, undefined, { connectorFrozen: frozenFor("wallester") });
    expect(calls).toEqual(["cards.list", "cards.reconcile", "cards.anomaly"]);
    calls.length = 0;
    await runWallesterSweepForAllTenants(fakePool, cards, undefined, { connectorFrozen: frozenFor() });
    expect(calls).toEqual(["cards.list", "cards.state", "cards.auth", "cards.tx", "cards.reconcile", "cards.anomaly"]);
  });

  const banking = (consents: number) => ({
    listConsents: recorder("bank.consents", Array.from({ length: consents }, (_, i) => ({ consent_id: `c${i + 1}`, state: "active" }))),
    listBankAccounts: recorder("bank.accounts", [{ bank_account_id: "a1" }]),
    verifyConsent: recorder("bank.verify", undefined), syncAccounts: recorder("bank.syncAccounts", { discovered: 1, updated: 0 }),
    syncTransactions: recorder("bank.syncTx", { inserted: 1, transitioned: 0, corrections_flagged: 0 }),
    reconcileBankTransactions: recorder("bank.reconcile", {}), runBankAnomalyDetection: recorder("bank.anomaly", {})
  }) as never;
  const bankFinance = { syncPendingNeonomicsPayments: recorder("bank.payments", noSync), runNeonomicsProviderAnomalyDetection: recorder("bank.payAnomaly", {}) } as never;

  it("bank-sveipet: frosset gjør ingen bankkall, lokale lesinger og avstemming kjører", async () => {
    const results = await runNeonomicsSweepForAllTenants(fakePool, banking(1), bankFinance, undefined, { connectorFrozen: frozenFor("neonomics") });
    expect(calls).toEqual(["bank.consents", "bank.accounts", "bank.reconcile", "bank.anomaly", "bank.payAnomaly"]);
    expect(results["t-1"]).toMatchObject({ consents_verified: 0, accounts_synced: 0, payments: noSync });
  });

  /** Et leverandørkall som setter frysen i det øyeblikket `trigger` kalles (eieren fryser mens sveipet går). */
  function freezingAt(trigger: string): { step: <T>(name: string, value: T) => () => Promise<T>; connectorFrozen: () => Promise<boolean> } {
    let frozen = false;
    return {
      step: <T>(name: string, value: T) => async (): Promise<T> => {
        calls.push(name);
        if (name === trigger) frozen = true;
        return value;
      },
      connectorFrozen: async () => frozen
    };
  }

  it("kort-sveipet: en frys som settes under kjøringen stopper neste kortkall, også innenfor samme kort", async () => {
    const local = ["cards.reconcile", "cards.anomaly"];
    for (const [trigger, before] of [
      ["cards.state", ["cards.list", "cards.state"]],
      ["cards.auth", ["cards.list", "cards.state", "cards.auth"]],
      ["cards.tx", ["cards.list", "cards.state", "cards.auth", "cards.tx"]]
    ] as const) {
      calls.length = 0;
      const { step, connectorFrozen } = freezingAt(trigger);
      await runWallesterSweepForAllTenants(fakePool, {
        listCards: step("cards.list", [{ card_id: "k1", provider_card_id: "p1" }, { card_id: "k2", provider_card_id: "p2" }]),
        syncCardState: step("cards.state", undefined), syncAuthorizations: step("cards.auth", { inserted: 0, updated: 0 }),
        syncTransactions: step("cards.tx", { inserted: 0, corrections_flagged: 0 }),
        reconcileCardTransactions: step("cards.reconcile", {}), runCardAnomalyDetection: step("cards.anomaly", {})
      } as never, undefined, { connectorFrozen });
      expect([trigger, calls]).toEqual([trigger, [...before, ...local]]);
    }
  });

  it("bank-sveipet: en frys som settes under kjøringen stopper neste bankkall, også innenfor samme samtykke", async () => {
    const local = ["bank.reconcile", "bank.anomaly", "bank.payAnomaly"];
    for (const [trigger, before] of [
      ["bank.verify", ["bank.consents", "bank.verify", "bank.accounts"]],
      ["bank.syncAccounts", ["bank.consents", "bank.verify", "bank.syncAccounts", "bank.accounts"]],
      ["bank.syncTx", ["bank.consents", "bank.verify", "bank.syncAccounts", "bank.accounts", "bank.syncTx"]]
    ] as const) {
      calls.length = 0;
      const { step, connectorFrozen } = freezingAt(trigger);
      await runNeonomicsSweepForAllTenants(fakePool, {
        listConsents: step("bank.consents", [{ consent_id: "c1", state: "active" }]),
        listBankAccounts: step("bank.accounts", [{ bank_account_id: "a1" }, { bank_account_id: "a2" }]),
        verifyConsent: step("bank.verify", undefined), syncAccounts: step("bank.syncAccounts", { discovered: 1, updated: 0 }),
        syncTransactions: step("bank.syncTx", { inserted: 1, transitioned: 0, corrections_flagged: 0 }),
        reconcileBankTransactions: step("bank.reconcile", {}), runBankAnomalyDetection: step("bank.anomaly", {})
      } as never, { syncPendingNeonomicsPayments: step("bank.payments", noSync), runNeonomicsProviderAnomalyDetection: step("bank.payAnomaly", {}) } as never, undefined, { connectorFrozen });
      expect([trigger, calls]).toEqual([trigger, [...before, ...local]]);
    }
  });

  it("kan frys-tilstanden ikke leses, hoppes leverandørkallet over (fail closed) og feilen meldes", async () => {
    const failures = new SweepFailureCollector();
    await runStripePaymentSyncForAllTenants(fakePool, finance, failures, { connectorFrozen: async () => { throw new Error("database nede"); } });
    expect(calls).toEqual(["stripe.anomaly"]);
    expect(failures.failures).toEqual([{ tenant_id: "t-1", scope: "freeze_check", error: "database nede" }]);
  });

  it("betalingssynkene spør før hver betaling og refusjon: en frys som settes under kjøringen stopper resten", async () => {
    const intents = ["stripe", "vipps", "neonomics"].flatMap((provider) => [1, 2].map((n) => ({ id: `fin-pi-secfix35-${provider}-${n}`, provider })));
    for (const { id, provider } of intents) {
      await db.adminPool.query(
        `INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, purpose, amount_ore, currency, vendor_name, account_code, provider, owner_person_id, state, provider_ref)
         VALUES ($1, $2, $3, 'secfix35', 100, 'NOK', 'Syntetisk mottaker', '6540', $4, $5, 'provider_acknowledged', $6)`,
        [id, TENANT, `idem-${id}`, provider, OWNER, `ref-${id}`]
      );
    }
    await db.adminPool.query(
      `INSERT INTO stripe_refunds (refund_id, tenant_id, payment_intent_id, idempotency_key, state, amount_ore, currency, provider_ref)
       VALUES ('fin-rf-secfix35-1', $1, 'fin-pi-secfix35-stripe-1', 'idem-rf-secfix35', 'provider_acknowledged', 50, 'NOK', 're-secfix35')`,
      [TENANT]
    );
    const service = new FinanceService(db.appPool);
    const refreshed: string[] = [];
    let freezeAfter = Number.POSITIVE_INFINITY;
    const record = async (_tenant: string, _space: string, id: string): Promise<never> => { refreshed.push(id); return {} as never; };
    for (const method of ["refreshStripePaymentState", "refreshStripeRefundState", "refreshVippsPaymentState", "refreshNeonomicsPaymentState"] as const) {
      vi.spyOn(service, method).mockImplementation(record as never);
    }
    const connectorFrozen = async (): Promise<boolean> => refreshed.length >= freezeAfter;
    const noBank = { listConsents: async () => [], listBankAccounts: async () => [], reconcileBankTransactions: async () => ({}), runBankAnomalyDetection: async () => ({}) } as never;
    const ownTenant = { query: async () => ({ rows: [{ tenant_id: TENANT }] }) } as unknown as pg.Pool;
    const sweeps: Record<string, () => Promise<unknown>> = {
      stripe: () => runStripePaymentSyncForAllTenants(ownTenant, service, undefined, { connectorFrozen }),
      vipps: () => runVippsPaymentSyncForAllTenants(ownTenant, service, undefined, { connectorFrozen }),
      neonomics: () => runNeonomicsSweepForAllTenants(ownTenant, noBank, service, undefined, { connectorFrozen })
    };
    const run = async (provider: string, after: number): Promise<number> => {
      refreshed.length = 0;
      freezeAfter = after;
      await sweeps[provider]!();
      return refreshed.length;
    };
    // Uten frys: to betalinger per leverandør (pluss én refusjon for Stripe). Med frys etter første: kun den ene. Etter siste betaling: refusjonen stoppes.
    expect([await run("stripe", Number.POSITIVE_INFINITY), await run("stripe", 1), await run("stripe", 2)]).toEqual([3, 1, 2]);
    expect([await run("vipps", Number.POSITIVE_INFINITY), await run("vipps", 1)]).toEqual([2, 1]);
    expect([await run("neonomics", Number.POSITIVE_INFINITY), await run("neonomics", 1)]).toEqual([2, 1]);
  });

  it("porten husker en frys for tenanten og logger én linje", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    let reads = 0;
    const gate = sweepFreezeGate({ connectorFrozen: async () => { reads += 1; return true; } }, "vipps", "t-1");
    expect([await gate(), await gate(), await gate()]).toEqual([true, true, true]);
    expect(reads).toBe(1);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({ msg: "finance_sweep_vendor_calls_skipped_connector_frozen", connector_id: "vipps", tenant_id: "t-1" });
  });

  it("avstemmingssveipet: Fiken-frys gis videre til tjenesten, uten frys gis den ikke", async () => {
    const seen: unknown[] = [];
    const reconciliation = {
      reconcileFinance: async (_t: string, _m: string, _trigger: string, options: unknown) => {
        seen.push(options);
        return { run_id: "r1", checks: {}, findings_open: 0, findings_new: 0, findings_reopened: 0, findings_resolved: 0, notified: null };
      },
      deliverPendingAlert: async () => ({ notified: null })
    } as never;
    await runFinanceReconciliationForAllTenants(fakePool, reconciliation, undefined, { connectorFrozen: frozenFor("fiken") });
    await runFinanceReconciliationForAllTenants(fakePool, reconciliation, undefined, { connectorFrozen: frozenFor("stripe") });
    const failures = new SweepFailureCollector();
    await runFinanceReconciliationForAllTenants(fakePool, reconciliation, failures, { connectorFrozen: async () => { throw new Error("database nede"); } });
    expect(seen).toEqual([
      { deferAlert: true, skipFiken: false, fikenFrozen: true }, { deferAlert: true, skipFiken: false }, { deferAlert: true, skipFiken: false, fikenFreezeUnreadable: true }
    ]);
    expect(failures.failures.map((f) => f.scope)).toEqual(["freeze_check"]);
  });

  it("ingen Fiken-funn lukkes mens Fiken er frosset (eller frysen er ulesbar); en komplett liste uten frys lukker funnet", async () => {
    await db.adminPool.query(
      `INSERT INTO finance_reconciliation_findings (finding_id, tenant_id, finding_key, kind, severity, subject_type, subject_id, summary)
       VALUES ('fin-fnd-secfix35', $1, 'fiken_posting_missing:payment_intent:secfix35', 'fiken_posting_missing', 'critical', 'payment_intent', 'secfix35', 'syntetisk funn')`,
      [TENANT]
    );
    const status = async (): Promise<unknown> => (await db.adminPool.query("SELECT status FROM finance_reconciliation_findings WHERE finding_id = 'fin-fnd-secfix35'")).rows[0]?.status;
    let reads = 0;
    const fiken = { listPostings: async (): Promise<FikenPostingListing> => { reads += 1; return { complete: true, entries: [] } as unknown as FikenPostingListing; } };
    const svc = new FinanceReconciliationService(db.appPool, { fiken });
    for (const [options, check] of [[{ fikenFrozen: true }, "skipped_connector_frozen"], [{ fikenFreezeUnreadable: true }, "skipped_freeze_check_failed"]] as const) {
      const report = await svc.reconcileFinance(TENANT, "business", "sweep", options);
      expect([reads, report.checks["fiken"], await status()]).toEqual([0, check, "open"]);
    }
    await svc.reconcileFinance(TENANT, "business", "sweep");
    expect([reads, await status()]).toEqual([1, "resolved"]);
  });

  it("avstemmingen med frosset Fiken leser ikke Fiken og sier det i sjekkene; uten frys leses den", async () => {
    let reads = 0;
    const fiken = { listPostings: async (): Promise<FikenPostingListing | null> => { reads += 1; return null; } };
    const svc = new FinanceReconciliationService(db.appPool, { fiken });
    const frozen = await svc.reconcileFinance(TENANT, "business", "sweep", { fikenFrozen: true });
    expect([reads, frozen.checks["fiken"], frozen.checks["local"]]).toEqual([0, "skipped_connector_frozen", "ok"]);
    const open = await svc.reconcileFinance(TENANT, "business", "sweep");
    expect([reads, open.checks["fiken"]]).toEqual([1, "skipped_no_credentials"]);
  });

  it("frys-sjekken for disse veiene ser en frys lagret under verktøy-id-en (e-post) eller register-id-en", async () => {
    const check = connectorFrozenCheck(controls);
    expect(await check("gmail")).toBe(false);
    await whileFrozen("gmail", async () => {
      expect(await check("gmail")).toBe(true);
    });
    await whileFrozen("finance_stripe", async () => {
      expect(await check("stripe")).toBe(true);
    });
    await whileFrozen("stripe", async () => {
      expect(await check("stripe")).toBe(true);
      expect(await check("vipps")).toBe(false);
    });
  });

  it("opphevelse med register-id-en fjerner den og målene en frys av den oversettes til, aldri en annen tilkoblings frys (for stripe, vipps, neonomics og fiken blir verktøy-raden stående)", async () => {
    const own = new Map(FREEZABLE.map((c) => [c.id, connectorFreezeForms(c.id)]));
    const all = [...new Set([...own.values()].flat())].sort();
    const removedBy: Record<string, string[]> = {};
    try {
      for (const [id, forms] of own) {
        for (const target of all) await controls.freezeConnectorDurable(target, "secfix35", OWNER);
        await service.unfreezeConnector(id, OWNER);
        const left = new Set((await controls.listFrozenConnectorsDurable()).map((row) => row.connector_id));
        const removed = all.filter((target) => !left.has(target));
        const translated = resolver(id);
        expect([id, removed]).toEqual([id, [...new Set([id, ...(translated.ok ? translated.targets : [])])].filter((target) => all.includes(target)).sort()]);
        expect([id, removed.filter((target) => !forms.includes(target))]).toEqual([id, []]);
        removedBy[id] = removed;
      }
    } finally {
      for (const target of all) await controls.unfreezeConnectorDurable(target, OWNER);
    }
    for (const id of ["stripe", "vipps", "neonomics", "fiken"]) expect([id, removedBy[id]]).toEqual([id, [id]]);
    expect(removedBy["wallester"]).toEqual(["finance_wallester", "wallester"]);
    expect(removedBy["google_calendar"]).toEqual(["calendar", "google_calendar"]);
  });

  it("kortets «Gjenoppta» lover «virker igjen» bare når alt er åpent etterpå; ellers navngir det radene som blir stående (ekte kort, tjeneste og gateway)", async () => {
    const center = createIntegrationCenter({
      pool: new ScriptedPool([]).asPool(),
      toolGateway: {
        secretPresence: async () => true, secretsHealth: () => "healthy", health: new Map(), list: () => universe,
        get: (tool: string, action: string) => universe.find((d) => d.tool_id === tool && d.action === action)
      } as never,
      ownerControls: controls,
      unfreezeTargets: (id) => { const translated = resolver(id); return translated.ok ? translated.targets : []; }
    });
    const cards = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date() });
    cards.register(center);
    const clearFreezes = async (): Promise<void> => {
      for (const row of await controls.listFrozenConnectorsDurable()) await controls.unfreezeConnectorDurable(row.connector_id, OWNER);
    };
    const problems: string[] = [];
    const kept = new Set<string>();
    let promised = 0;
    try {
      for (const connector of FREEZABLE) {
        const mine = probes.filter((p) => mustStop(connector, p.def, p.ref));
        const others = [...new Set([...connectorFreezeForms(connector.id), ...mine.map((p) => p.def.tool_id)])].filter((row) => row !== connector.id);
        // Register-id-en alene, sammen med hver annen rad som stopper tilkoblingen, og sammen med alle på en gang.
        for (const rows of [[connector.id], ...others.map((row) => [connector.id, row]), [connector.id, ...others]]) {
          await clearFreezes();
          for (const row of rows) await controls.freezeConnectorDurable(row, "secfix35", OWNER);
          const report = (await cards.report("integration", identity)) as ControlCenterReport;
          const action = report.actions.find((a) => a.id === `integration.unfreeze:${connector.id}`);
          if (action === undefined) {
            problems.push(`${connector.id} [${rows.join(",")}]: ingen «Gjenoppta»`);
            continue;
          }
          await service.unfreezeConnector((action.body as { parameters: { connector_id: string } }).parameters.connector_id, OWNER);
          const left = (await controls.listFrozenConnectorsDurable()).map((row) => row.connector_id);
          const blocked: Probe[] = [];
          for (const p of mine) if (!(await run(p)).reached) blocked.push(p);
          const text = action.description_no ?? "";
          if (text.endsWith("virker igjen.")) {
            promised += 1;
            if (blocked.length > 0) problems.push(`${connector.id} [${rows.join(",")}]: lover «virker igjen», men ${blocked.length} handlinger er stoppet (igjen: ${left.join(",")})`);
            continue;
          }
          kept.add(connector.id);
          const named = [...(text.split("handlinger: ")[1] ?? "").matchAll(/«([^»]+)»/g)].map((m) => m[1] as string);
          const unnamed = blocked.filter((p) => !named.some((row) => row === p.def.tool_id || (p.def.connector_ids_for?.(p.ref) ?? []).includes(row)));
          if (blocked.length === 0 || unnamed.length > 0 || named.some((row) => !left.includes(row)) || !text.includes("Autoritet-senteret")) {
            problems.push(`${connector.id} [${rows.join(",")}]: blokkert=${blocked.length}, igjen=${left.join(",")}, tekst=${text}`);
          }
        }
      }
    } finally {
      await clearFreezes();
    }
    expect(problems).toEqual([]);
    expect(promised).toBeGreaterThan(FREEZABLE.length);
    for (const id of ["stripe", "vipps", "neonomics", "fiken", "telnyx"]) expect(kept, id).toContain(id);
  }, 600_000);

  it("kameravaktens stoppsjekk ser en frys lagret under begge navnene på Home Assistant", async () => {
    for (const stored of ["home_assistant", "home-assistant"]) {
      const guard = createVisionPollerGuard({
        killSwitch: { isActiveDurable: async () => false },
        controls: { isFrozenDurable: async (id) => id === stored, isRevokedDurable: async () => false }
      });
      expect([stored, await guard.blocked()]).toEqual([stored, "connector_frozen"]);
    }
  });

  function poller(paused: (() => Promise<boolean>) | undefined, failures: TelegramPollFailure[] = []): { poller: TelegramCommandPoller; fetches: () => number } {
    let fetches = 0;
    vi.stubGlobal("fetch", async () => {
      fetches += 1;
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const instance = new TelegramCommandPoller("token-for-test", "42", { brief: async () => "", status: async () => "" }, async () => undefined, {
      ...(paused !== undefined ? { paused } : {}), onFailure: (f) => failures.push(f)
    });
    return { poller: instance, fetches: () => fetches };
  }

  it("Telegram-polleren henter ingenting mens tilkoblingen er frosset, henter igjen etter opphevelse, og logger kun overgangene", async () => {
    const check = connectorFrozenCheck(controls);
    const p = poller(() => check("telegram"));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    await p.poller.poll();
    expect(lines).toEqual([]);
    await whileFrozen("telegram", async () => {
      await p.poller.poll();
      await p.poller.poll();
      expect(p.fetches()).toBe(1);
    });
    await p.poller.poll();
    await p.poller.poll();
    expect(p.fetches()).toBe(3);
    expect(lines.map((line) => JSON.parse(line) as object)).toEqual([{ msg: "telegram_poll_paused_connector_frozen" }, { msg: "telegram_poll_resumed" }]);
    vi.unstubAllGlobals();
  });

  it("lesingen av frys-tilstanden har en frist: en lesing som aldri svarer er en lesefeil, ikke «ikke frosset»", async () => {
    const hanging = { isFrozenDurable: () => new Promise<boolean>(() => undefined) };
    await expect(connectorFrozenCheck(hanging, { readTimeoutMs: 20 })("telegram")).rejects.toThrow("connector_freeze_read_timeout");
    vi.useFakeTimers();
    try {
      const rejected = expect(connectorFrozenCheck(hanging)("telegram")).rejects.toThrow("connector_freeze_read_timeout");
      await vi.advanceTimersByTimeAsync(CONNECTOR_FREEZE_READ_TIMEOUT_MS);
      await rejected;
      expect(CONNECTOR_FREEZE_READ_TIMEOUT_MS).toBe(3_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("en hengende lesing holder ikke på forbindelser: mange og gjentatte kall gir høyst én ventende spørring, alle avvises, og databasen avbryter spørringen mens låsen står", async () => {
    const check = connectorFrozenCheck(controls);
    const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
    const waiting = async (): Promise<number> =>
      Number((await db.adminPool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%owner_control_state%'`)).rows[0].n);
    const outcomes: Array<Promise<string>> = [];
    let mostWaiting = 0;
    let mostBusy = 0;
    const blocker = await db.adminPool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE owner_control_state IN ACCESS EXCLUSIVE MODE");
      for (let wave = 0; wave < 10; wave += 1) {
        for (let call = 0; call < 12; call += 1) outcomes.push(check("telegram").then((frozen) => `svar:${frozen}`, () => "avvist"));
        await wait(150);
        mostWaiting = Math.max(mostWaiting, await waiting());
        mostBusy = Math.max(mostBusy, db.appPool.totalCount - db.appPool.idleCount);
      }
      expect({ mostWaiting, mostBusy }).toEqual({ mostWaiting: 1, mostBusy: 1 });
      await expect(Promise.race([db.appPool.query("SELECT 1").then(() => "svarer"), wait(1_000).then(() => "henger")])).resolves.toBe("svarer");
      expect(new Set(await Promise.all(outcomes))).toEqual(new Set(["avvist"]));
      // Låsen står fortsatt: spørringen blir ikke liggende til den slippes.
      for (let round = 0; round < 40 && (await waiting()) > 0; round += 1) await wait(100);
      expect(await waiting()).toBe(0);
      expect(db.appPool.totalCount - db.appPool.idleCount).toBe(0);
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
    }
    await expect(check("telegram")).resolves.toBe(false);
  }, 60_000);

  it("et kall som kommer mens en lesing pågår, får svaret fra en ny lesing - aldri fra den som startet før kallet", async () => {
    const pending: Array<(frozen: boolean) => void> = [];
    const check = connectorFrozenCheck({ isFrozenDurable: () => new Promise<boolean>((done) => pending.push(done)) });
    const first = check("telegram");
    const later = [check("telegram"), check("telegram")];
    expect(pending).toHaveLength(1);
    pending[0]?.(false);
    await expect(first).resolves.toBe(false);
    expect(pending).toHaveLength(2);
    pending[1]?.(true);
    await expect(Promise.all(later)).resolves.toEqual([true, true]);
    expect(pending).toHaveLength(2);
  });

  it("ett enkelt ventende kall får også en ny lesing, ikke en fristfeil", async () => {
    const pending: Array<(frozen: boolean) => void> = [];
    const check = connectorFrozenCheck({ isFrozenDurable: () => new Promise<boolean>((done) => pending.push(done)) });
    const first = check("telegram");
    const later = check("telegram");
    pending[0]?.(false);
    await expect(first).resolves.toBe(false);
    expect(pending).toHaveLength(2);
    pending[1]?.(true);
    await expect(later).resolves.toBe(true);
  });

  it("to tilkoblinger som leses samtidig får hver sitt svar: frysen av den ene gjelder ikke den andre", async () => {
    const pending: Array<{ id: string; done: (frozen: boolean) => void }> = [];
    const check = connectorFrozenCheck({ isFrozenDurable: (id) => new Promise<boolean>((done) => pending.push({ id, done })) });
    const frozen = check("tilkobling-a");
    const open = check("tilkobling-b");
    expect(pending.map((p) => p.id)).toEqual(["tilkobling-a", "tilkobling-b"]);
    pending[1]?.done(false);
    await expect(open).resolves.toBe(false);
    pending[0]?.done(true);
    await expect(frozen).resolves.toBe(true);
  });

  it("en avbrutt lesing som svarer etter fristen, påvirker verken den neste lesingen eller dem som venter på den", async () => {
    const pending: Array<{ done: (frozen: boolean) => void; fail: (err: unknown) => void }> = [];
    const check = connectorFrozenCheck({ isFrozenDurable: () => new Promise<boolean>((done, fail) => pending.push({ done, fail })) }, { readTimeoutMs: 1_000 });
    vi.useFakeTimers();
    try {
      const first = expect(check("tilkobling-a")).rejects.toThrow("connector_freeze_read_timeout");
      await vi.advanceTimersByTimeAsync(600);
      const second = check("tilkobling-a");
      await vi.advanceTimersByTimeAsync(400);
      await first;
      expect(pending).toHaveLength(2);
      const third = check("tilkobling-a");
      pending[0]?.fail(new Error("avbrutt"));
      await vi.advanceTimersByTimeAsync(0);
      expect(pending).toHaveLength(2);
      pending[1]?.done(false);
      await expect(second).resolves.toBe(false);
      expect(pending).toHaveLength(3);
      pending[2]?.done(true);
      await expect(third).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fristen regnes fra kallet, også for et kall som venter på at en tidligere lesing skal bli ferdig", async () => {
    const check = connectorFrozenCheck({ isFrozenDurable: () => new Promise<boolean>(() => undefined) });
    vi.useFakeTimers();
    try {
      const first = expect(check("telegram")).rejects.toThrow("connector_freeze_read_timeout");
      await vi.advanceTimersByTimeAsync(1_000);
      let settled = false;
      const second = expect(check("telegram").finally(() => { settled = true; })).rejects.toThrow("connector_freeze_read_timeout");
      await vi.advanceTimersByTimeAsync(CONNECTOR_FREEZE_READ_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await Promise.all([first, second]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lesingen får en avgrensning: databasen får en kortere frist enn kalleren, og signalet avbrytes når fristen går ut", async () => {
    const bounds: Array<{ signal: AbortSignal; serverTimeoutMs: number } | undefined> = [];
    const check = connectorFrozenCheck({ isFrozenDurable: (_id, bound) => { bounds.push(bound); return new Promise<boolean>(() => undefined); } });
    vi.useFakeTimers();
    try {
      const rejected = expect(check("telegram")).rejects.toThrow("connector_freeze_read_timeout");
      expect(bounds[0]?.signal.aborted).toBe(false);
      expect(bounds[0]?.serverTimeoutMs).toBe(CONNECTOR_FREEZE_SERVER_TIMEOUT_MS);
      expect(CONNECTOR_FREEZE_SERVER_TIMEOUT_MS).toBeLessThan(CONNECTOR_FREEZE_READ_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(CONNECTOR_FREEZE_READ_TIMEOUT_MS);
      await rejected;
      expect(bounds[0]?.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Telegram-polleren henter heller ikke når frys-tilstanden ikke kan leses, og varsler det", async () => {
    const failures: TelegramPollFailure[] = [];
    const p = poller(async () => { throw new Error("database nede"); }, failures);
    await p.poller.poll();
    expect(p.fetches()).toBe(0);
    expect(failures.map((f) => f.kind)).toEqual(["freeze_check"]);
    vi.unstubAllGlobals();
  });

  const sent: string[] = [];
  const stubTelegram = (): void => {
    sent.length = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      sent.push(url);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    });
  };
  const source = { name: "test-base", get: async () => "value-for-test" };
  const alert = { check: "database", severity: "critical", message: "databasen svarer ikke", runbook: "docs/runbooks/x.md", at: "2026-12-31T00:00:00.000Z" } as const;

  it("nødvarselet respekterer en frys av telegram og sendes igjen etter opphevelse", async () => {
    stubTelegram();
    const sink = createWatchdogAlertSink({ source, controls, log: () => undefined });
    await whileFrozen("telegram", async () => {
      await expect(sink.send(alert)).rejects.toThrow("watchdog_alert_connector_frozen");
      expect(sent).toEqual([]);
    });
    await sink.send(alert);
    expect(sent).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it("nødvarselet sendes når frys-tilstanden ikke kan leses (databasen nede), og det logges med faste felt", async () => {
    stubTelegram();
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await new Promise<void>((done) => server.close(() => done()));
    const dead = new pg.Pool({ host: "127.0.0.1", port, user: "x", database: "x", connectionTimeoutMillis: 1_000 });
    dead.on("error", () => undefined);
    try {
      const lines: string[] = [];
      await createWatchdogAlertSink({ source, controls: new OwnerControls(new KillSwitch(), dead), log: (line) => lines.push(line) }).send(alert);
      expect(sent).toHaveLength(1);
      expect(lines.map((l) => JSON.parse(l) as object)).toContainEqual({ msg: "watchdog_alert_freeze_check_failed", ref: "telegram", failed_open: true });
      for (const line of lines) expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(["failed_open", "msg", "ref"]);
    } finally {
      await dead.end();
      vi.unstubAllGlobals();
    }
  });
});

describe("komposisjonsroten kobler frys-sjekken til veiene utenom gatewayen", () => {
  const main = readFileSync(resolve(import.meta.dirname, "../src/main.ts"), "utf8");

  it("finans-sveipene får frys-sjekken før de startes, og Telegram-polleren pauses av den", () => {
    const wiring = main.indexOf("Object.assign(financeSweepOptions, { connectorFrozen });");
    expect(wiring).toBeGreaterThan(main.indexOf("const ownerControls = new OwnerControls("));
    expect(wiring).toBeLessThan(main.indexOf("runStripePaymentSyncForAllTenants(pool, financeService, failures, financeSweepOptions)"));
    expect(main).toContain("const connectorFrozen = connectorFrozenCheck(ownerControls);");
    expect(main).toContain('paused: () => connectorFrozen("telegram"),');
  });
});
