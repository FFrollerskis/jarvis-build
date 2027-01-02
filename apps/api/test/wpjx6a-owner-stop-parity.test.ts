import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { PROVIDER_CREDENTIAL_REFS as COMMS_PROVIDER_CREDENTIAL_REFS } from "@jarvis/comms";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { connectorOwnerStop } from "@jarvis/executive";
import { KillSwitch, OwnerControls, type PolicyGateway } from "@jarvis/policy";
import {
  CONNECTOR_REGISTRY, FINANCE_PROVIDER_CREDENTIAL_REFS, ToolGateway, actionOwnerStop, ownerStopSnapshotOf, revocationAwareSecrets, withFreezeCoverage,
  type ConnectorDefinition, type ConnectorStatus, type ToolDefinition, type ToolTransport
} from "@jarvis/tool-gateway";
import { connectorFrozenCheck } from "../src/connector-freeze.ts";
import { createFreezeTargetResolver, ownerControlTargetResolvers } from "../src/owner-control-targets.ts";
import { createOwnerControlsService } from "../src/provider-pause.ts";
import { annotateConnectorFacts, connectorStopFacts } from "../src/self-model-connectors.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-JX6a: selvdiagnosen og statusverktøyene sier «stanset» etter `actionOwnerStop` og `connectorOwnerStop`. Denne testen holder dommen lik gatewayens: for hver frys-id og credential-ref som hører til en tilkobling,
 * kjøres hvert registrerte kall som bruker tilkoblingen gjennom den EKTE `ToolGateway` (delt `owner_control_state` i ekte Postgres, ekte revokasjonsbevisst leser; kun leverandøren, policyen og parameterkontrollene
 * er byttet ut). Hvilke kall som bruker en tilkobling regnes fra HELE registeret, ikke fra tilkoblingens egen handlingsliste.
 */
const OWNER = "person-owner";
const TENANT = "tenant-a";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "home", session_id: "sess-jx6a-parity", device_id: "dev-pc", channel: "web", auth_strength: "signed" };
const universe = productionClassCUniverse();
const allowAll = { authorize: async () => ({ decision: "ALLOW", reason: "test_allow_all", decision_id: "dec-jx6a" }) } as unknown as PolicyGateway;
const passthroughSchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];
/** En ref ingen kontroll kan være rettet mot (brukes for å vise at en per-kall-dom faktisk avhenger av referansen). */
const UNRELATED_REF = "JARVIS_UNRELATED_TEST_REF";
const DENIALS: readonly string[] = ["connector_frozen", "credential_revoked"];

class Counting implements ToolTransport {
  calls = 0;
  async invoke(): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls += 1;
    return { data: { ok: true } };
  }
}

let db: H0Db;
let controls: OwnerControls;
let killSwitch: KillSwitch;
let counter = 0;

/** Klon der bare det som ikke er en stoppkontroll er byttet: transport, skjema, rate-grense, parameterkontroller og hva en per-kall-oppløsning svarer. */
function gatewayFor(def: ToolDefinition, resolvedRef: string): { run: () => Promise<string> } {
  const transport = new Counting();
  const rest: Record<string, unknown> = { ...def };
  delete rest["parameterAuthorizer"];
  delete rest["preflight_validator"];
  const clone = {
    ...rest, input_schema: passthroughSchema, transport, rate_limit_per_minute: 1_000_000,
    ...(def.credential_ref_resolver !== undefined ? { credential_ref_resolver: async () => resolvedRef } : {})
  } as unknown as ToolDefinition;
  const gateway = new ToolGateway(db.appPool, allowAll, revocationAwareSecrets({ name: "test-base", get: async () => "base-value-for-test" }, controls, { exemptRefs: [BUSINESS_INTERNAL_CREDENTIAL_REF] }), controls);
  gateway.register(clone);
  return {
    run: async () => {
      const before = transport.calls;
      const result = await gateway.execute({ identity, tool_id: def.tool_id, action: def.action, parameters: {}, idempotency_key: `k-jx6a-${(counter += 1)}` });
      return transport.calls > before ? "reached" : result.ok ? "not_reached" : String(result.reason);
    }
  };
}

interface Use { def: ToolDefinition; ref: string }
const key = (d: { tool_id: string; action: string }): string => `${d.tool_id}.${d.action}`;
/** Referansene per-kall-oppløsningene faktisk kan gi, skrevet uavhengig av implementasjonen. En ny definisjon med resolver får klassifiseringstesten til å feile til den er ført opp her. */
function resolvedRefs(def: ToolDefinition): readonly string[] | null {
  if (def.tool_id === "comms") return Object.values(COMMS_PROVIDER_CREDENTIAL_REFS);
  if (def.tool_id === "telephony" && def.action === "place_call") return [COMMS_PROVIDER_CREDENTIAL_REFS.twilio, COMMS_PROVIDER_CREDENTIAL_REFS.telnyx];
  if (def.tool_id === "finance" && def.action === "submit_payment_intent") return Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS);
  return null;
}

/** Registrerte kall som bruker tilkoblingen, med referansen de bruker (delt token mellom to produkter følger live-test-verktøyet, som i kontrollsenteret). */
function usesOf(connector: ConnectorDefinition): Use[] {
  const own = new Set([...connector.credential_refs, ...(connector.optional_credential_refs ?? [])]);
  return universe.flatMap((def): Use[] => {
    const reaches = (ref: string) => def.connector_ids_for?.(ref).includes(connector.id) === true;
    if (def.credential_ref_resolver !== undefined) return (resolvedRefs(def) ?? []).filter(reaches).map((ref) => ({ def, ref }));
    const liveTest = connector.live_test?.tool_id === def.tool_id && connector.live_test.action === def.action;
    const product = CONNECTOR_REGISTRY.find((c) => c.live_test?.tool_id === def.tool_id)?.id ?? connector.id;
    return liveTest || reaches(def.credential_ref) || (own.has(def.credential_ref) && product === connector.id) ? [{ def, ref: def.credential_ref }] : [];
  });
}

const statuses = CONNECTOR_REGISTRY.map((c) => ({ id: c.id, display_name: c.id, category: c.category, configured: true, credentials: [], test_method: "live", health: null }) as ConnectorStatus);
const annotated = new Map(annotateConnectorFacts(statuses, universe).map((s) => [s.id, s]));
const targets = CONNECTOR_REGISTRY.filter((c) => c.category !== "model_provider").map((c) => ({ source: annotated.get(c.id)!, uses: usesOf(c) })).filter((t) => t.uses.length > 0);
type Target = (typeof targets)[number];

const snapshotNow = async () => ownerStopSnapshotOf(await createOwnerControlsService(killSwitch, controls).getControlState());

/** Sammenlign dommen med gatewayen under kontrollene slik de står i databasen nå. Returnerer avvik. */
async function mismatches(target: Target, label: string): Promise<{ wrong: string[]; verdicts: string[]; scope: string | undefined }> {
  const snapshot = await snapshotNow();
  const cache = new Map<string, string>();
  const run = async (def: ToolDefinition, ref: string): Promise<string> => {
    const id = `${key(def)}|${ref}`;
    if (!cache.has(id)) cache.set(id, await gatewayFor(def, ref).run());
    return cache.get(id)!;
  };
  const wrong: string[] = [];
  const verdicts: string[] = [];
  // 1) Per definisjon (slik `get_capability_status` spør): dommen er gatewayens, også når referansen velges per kall.
  for (const def of new Set(target.uses.map((u) => u.def))) {
    const verdict = actionOwnerStop(def, snapshot);
    verdicts.push(String(verdict));
    const own = await run(def, def.credential_ref);
    const ok = verdict === null ? own === "reached"
      : verdict === "frozen" ? own === "connector_frozen"
        : verdict === "revoked" ? own === "credential_revoked"
          : DENIALS.includes(own) && (await run(def, UNRELATED_REF)) === "reached";
    // En dom som gjelder uansett referanse, skal også gjelde når oppløsningen gir noe annet.
    const certain = def.credential_ref_resolver !== undefined && (verdict === "frozen" || verdict === "revoked") ? (await run(def, UNRELATED_REF)) === own : true;
    if (!ok || !certain) wrong.push(`${label}: ${key(def)} dom=${verdict} gateway=${own}`);
  }
  // 2) Per tilkobling: hvert kall som bruker tilkoblingen, med sin referanse, avgjør hva tilkoblingen kan påstås å være.
  const results: Array<{ name: string; result: string }> = [];
  for (const use of target.uses) results.push({ name: key(use.def), result: await run(use.def, use.ref) });
  const unproven = results.filter((r) => r.result !== "reached" && !DENIALS.includes(r.result));
  if (unproven.length > 0) wrong.push(`${label}: uventet utfall ${unproven.map((r) => `${r.name}=${r.result}`).join(", ")}`);
  const reached = [...new Set(results.filter((r) => r.result === "reached").map((r) => r.name))].sort();
  const denied = results.filter((r) => DENIALS.includes(r.result)).length;
  const stop = connectorOwnerStop(target.source, snapshot);
  if (stop === null) {
    if (denied > 0) wrong.push(`${label}: ${target.source.id} - noe nektes, men ingen stopp er meldt`);
  } else {
    const open = [...new Set([...stop.allowed, ...stop.per_call])].sort();
    if (JSON.stringify(open) !== JSON.stringify(reached)) wrong.push(`${label}: ${target.source.id} - meldt åpent [${open.join(",")}], gatewayen slipper [${reached.join(",")}]`);
    if ((stop.scope === "all") !== (denied === results.length && !stop.incomplete)) wrong.push(`${label}: ${target.source.id} - scope=${stop.scope}, men ${denied} av ${results.length} kall nektes`);
    if (stop.scope === "some" && denied === 0 && !stop.incomplete) wrong.push(`${label}: ${target.source.id} - meldt delvis stanset, men ingenting nektes`);
  }
  return { wrong, verdicts, scope: stop?.scope };
}

beforeAll(async () => {
  db = await startH0Db("jx6aparity");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  killSwitch = new KillSwitch(db.appPool);
  controls = new OwnerControls(killSwitch, db.appPool, { owner_person_id: OWNER });
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

/** Tilkoblinger med veier som kaller en leverandør utenom ToolGateway (finans-sveip og -avstemming, Telegram-polling, kameraer og nødvarsel). */
const BACKGROUND = ["telegram", "stripe", "vipps", "neonomics", "fiken", "wallester", "home_assistant"];

describe("stopp-dommen i status og diagnose er gatewayens dom", () => {
  it("hver definisjon med resolver er klassifisert, og hver tilkobling har nøyaktig kallene som bruker den", () => {
    expect(universe.filter((d) => d.credential_ref_resolver !== undefined && resolvedRefs(d) === null).map(key)).toEqual([]);
    const wrong = CONNECTOR_REGISTRY.filter((c) => c.category !== "model_provider").flatMap((c) => {
      const facts = [...new Set(annotated.get(c.id)!.actions.map((a) => `${key(a)}|${a.credential_ref}`))].sort();
      const uses = [...new Set(usesOf(c).map((u) => `${key(u.def)}|${u.ref}`))].sort();
      return JSON.stringify(facts) === JSON.stringify(uses) ? [] : [`${c.id}: fakta [${facts.join(",")}] mot bruk [${uses.join(",")}]`];
    });
    expect(wrong).toEqual([]);
  });

  it("en statisk handling registerdekningen tilordner uten at kontrollsenteret kobler den (valgfri referanse), står i faktaene og stoppes", () => {
    const base = universe.find((d) => d.tool_id === "github" && d.credential_ref === "JARVIS_GITHUB_TOKEN")!;
    const raw: Record<string, unknown> = { ...base, tool_id: "annet_verktoy", action: "les", credential_ref: "JARVIS_GITHUB_APP_PRIVATE_KEY" };
    delete raw["connector_ids_for"];
    delete raw["declared_connector_ids_for"];
    const extra = withFreezeCoverage([raw as unknown as ToolDefinition]);
    const facts = connectorStopFacts([...universe, ...extra]).find((f) => f.id === "github")!;
    expect(facts.actions.map(key)).toContain("annet_verktoy.les");
    expect(connectorOwnerStop(facts, { frozen: new Set(["github"]), revoked: new Set<string>() })).toMatchObject({ scope: "all", frozen: true, allowed: [] });
  });

  it("frys av telefonverktøyet meldes bare på tilkoblingene det kan ringe gjennom", async () => {
    await controls.freezeConnectorDurable("telephony", "jx6a-parity", OWNER);
    try {
      const snapshot = await snapshotNow();
      const stopped = [...annotated.values()].filter((s) => !s.model_provider && connectorOwnerStop(s, snapshot) !== null).map((s) => s.id).sort();
      expect(stopped).toEqual(["telnyx", "twilio"]);
    } finally {
      await controls.unfreezeConnectorDurable("telephony", OWNER);
    }
  }, 120_000);

  it.each(BACKGROUND)("frys av %s gjennom eiertjenesten: dommen melder stanset og bakgrunnsveien er frosset, begge opphever samtidig", async (id) => {
    const service = createOwnerControlsService(killSwitch, controls, undefined, ownerControlTargetResolvers({ tools: () => universe }));
    const backgroundFrozen = connectorFrozenCheck(controls);
    const source = annotated.get(id)!;
    expect(await backgroundFrozen(id)).toBe(false);
    expect(connectorOwnerStop(source, await snapshotNow())).toBeNull();
    await service.freezeConnector(id, "jx6a-parity", OWNER);
    try {
      expect(await backgroundFrozen(id)).toBe(true);
      const target = targets.find((t) => t.source.id === id)!;
      expect((await mismatches(target, `frys ${id}`)).wrong).toEqual([]);
      // Samtykkeopphevingen i Jarvis rører ingen leverandør og er unntatt frysen; resten nektes.
      const open = id === "neonomics" ? ["finance_neonomics.revoke_consent"] : [];
      expect(connectorOwnerStop(source, await snapshotNow())).toMatchObject({ frozen: true, scope: open.length > 0 ? "some" : "all", allowed: open, per_call: [] });
    } finally {
      await service.unfreezeConnector(id, OWNER);
    }
    expect(await backgroundFrozen(id)).toBe(false);
    expect(connectorOwnerStop(source, await snapshotNow())).toBeNull();
  }, 300_000);

  it("uten kontroller nektes ingenting, verken av dommen eller gatewayen", async () => {
    expect(targets.length).toBeGreaterThan(30);
    const wrong: string[] = [];
    for (const target of targets) wrong.push(...(await mismatches(target, "uten kontroller")).wrong);
    expect(wrong).toEqual([]);
  }, 600_000);

  it("hvert frys-mål og hver credential-ref hos hver tilkobling gir samme dom som gatewayen", async () => {
    const wrong: string[] = [];
    const seen: string[] = [];
    const scopes = new Set<string | undefined>();
    for (const target of targets) {
      const freezeIds = [...new Set([...target.source.freeze_targets, ...target.uses.map((u) => u.def.tool_id)])];
      const refs = [...new Set([...target.source.revoke_refs, ...target.uses.map((u) => u.ref)])];
      const record = (result: Awaited<ReturnType<typeof mismatches>>) => {
        wrong.push(...result.wrong);
        seen.push(...result.verdicts);
        scopes.add(result.scope);
      };
      for (const id of freezeIds) {
        await controls.freezeConnectorDurable(id, "jx6a-parity", OWNER);
        try {
          record(await mismatches(target, `frys ${id}`));
        } finally {
          await controls.unfreezeConnectorDurable(id, OWNER);
        }
      }
      for (const ref of refs) {
        await controls.revokeCredentialDurable(ref, "jx6a-parity", OWNER);
        try {
          record(await mismatches(target, `tilbakekall ${ref}`));
        } finally {
          await controls.restoreCredentialDurable(ref, OWNER);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Alle utfall forekommer mange nok ganger, ellers har sammenligningen ikke prøvd noe.
    expect(seen.length).toBeGreaterThan(700);
    expect([...new Set(seen)].sort()).toEqual(["frozen", "null", "per_call", "revoked"]);
    expect([...scopes]).toEqual(expect.arrayContaining(["all", "some"]));
  }, 600_000);

  it.each([["finance_stripe", "stripe"], ["finance_vipps", "vipps"], ["finance_neonomics", "neonomics"]])("frys av verktøyet %s mot ekte register: dommen for %s følger gatewayen", async (tool, connector) => {
    // Eierveien godtar verktøy-id-en som frys-mål, og det er den id-en som lagres.
    expect(createFreezeTargetResolver({ tools: () => universe })(tool)).toEqual({ ok: true, targets: [tool] });
    const target = targets.find((t) => t.source.id === connector)!;
    expect(target.source.actions.map(key)).toContain("finance.submit_payment_intent");
    await controls.freezeConnectorDurable(tool, "jx6a-parity", OWNER);
    try {
      expect((await mismatches(target, `frys ${tool}`)).wrong).toEqual([]);
      expect(connectorOwnerStop(target.source, await snapshotNow())).toMatchObject({ frozen: true });
    } finally {
      await controls.unfreezeConnectorDurable(tool, OWNER);
    }
  }, 300_000);
});
