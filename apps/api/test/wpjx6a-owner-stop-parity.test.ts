import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { KillSwitch, OwnerControls, type PolicyGateway } from "@jarvis/policy";
import {
  CONNECTOR_REGISTRY, ToolGateway, actionOwnerStop, ownerStopSnapshotOf, revocationAwareSecrets,
  type ConnectorStatus, type ToolDefinition, type ToolTransport
} from "@jarvis/tool-gateway";
import { createOwnerControlsService } from "../src/provider-pause.ts";
import { annotateConnectorFacts } from "../src/self-model-connectors.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-JX6a: selvdiagnosen og statusverktøyene sier «stanset» etter `actionOwnerStop`. Denne testen holder den dommen lik gatewayens: for hver frys-id og credential-ref som hører til en tilkobling,
 * kjøres hver av tilkoblingens registrerte handlinger gjennom den EKTE `ToolGateway` (delt `owner_control_state` i ekte Postgres, ekte revokasjonsbevisst leser; kun leverandøren og policyen er byttet ut).
 */
const OWNER = "person-owner";
const TENANT = "tenant-a";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "home", session_id: "sess-jx6a-parity", device_id: "dev-pc", channel: "web", auth_strength: "signed" };
const universe = productionClassCUniverse();
const allowAll = { authorize: async () => ({ decision: "ALLOW", reason: "test_allow_all", decision_id: "dec-jx6a" }) } as unknown as PolicyGateway;
const passthroughSchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];
/** En ref ingen kontroll kan være rettet mot (brukes for å vise at en per-kall-dom faktisk avhenger av referansen). */
const UNRELATED_REF = "JARVIS_UNRELATED_TEST_REF";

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

/** Klon der bare det som ikke er en stoppkontroll er byttet: transport, skjema, rate-grense, parameterautorisering og hva en per-kall-oppløsning svarer. */
function gatewayFor(def: ToolDefinition, resolvedRef: string): { run: () => Promise<string> } {
  const transport = new Counting();
  const rest: Record<string, unknown> = { ...def };
  delete rest["parameterAuthorizer"];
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

const statuses = CONNECTOR_REGISTRY.map((c) => ({ id: c.id, display_name: c.id, category: c.category, configured: true, credentials: [], test_method: "live", health: null }) as ConnectorStatus);
const sources = annotateConnectorFacts(statuses, universe).filter((s) => s.actions.length > 0);
const byKey = new Map(universe.map((d) => [`${d.tool_id}.${d.action}`, d]));

/** Sammenlign dommen for hver handling i tilkoblingen under kontrollene slik de står i databasen nå. Returnerer avvik. */
async function mismatches(source: (typeof sources)[number], label: string): Promise<{ wrong: string[]; verdicts: string[] }> {
  const snapshot = ownerStopSnapshotOf(await createOwnerControlsService(killSwitch, controls).getControlState());
  const wrong: string[] = [];
  const verdicts: string[] = [];
  for (const action of source.actions) {
    const def = byKey.get(`${action.tool_id}.${action.action}`)!;
    const verdict = actionOwnerStop(def, snapshot);
    verdicts.push(String(verdict));
    const own = await gatewayFor(def, def.credential_ref).run();
    const denial = own === "connector_frozen" || own === "credential_revoked";
    const ok = verdict === null ? own === "reached"
      : verdict === "frozen" ? own === "connector_frozen"
        : verdict === "revoked" ? own === "credential_revoked"
          : denial && (await gatewayFor(def, UNRELATED_REF).run()) === "reached";
    // En dom som gjelder uansett referanse, skal også gjelde når oppløsningen gir noe annet.
    const certain = def.credential_ref_resolver !== undefined && (verdict === "frozen" || verdict === "revoked")
      ? (await gatewayFor(def, UNRELATED_REF).run()) === own
      : true;
    if (!ok || !certain) wrong.push(`${label}: ${def.tool_id}.${def.action} dom=${verdict} gateway=${own}`);
  }
  return { wrong, verdicts };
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

describe("stopp-dommen i status og diagnose er gatewayens dom", () => {
  it("uten kontroller nektes ingenting, verken av dommen eller gatewayen", async () => {
    expect(sources.length).toBeGreaterThan(30);
    const wrong: string[] = [];
    for (const source of sources) wrong.push(...(await mismatches(source, "uten kontroller")).wrong);
    expect(wrong).toEqual([]);
  }, 600_000);

  it("hvert frys-mål og hver credential-ref hos hver tilkobling gir samme dom handling for handling", async () => {
    const wrong: string[] = [];
    const seen: string[] = [];
    for (const source of sources) {
      for (const target of source.freeze_targets) {
        await controls.freezeConnectorDurable(target, "jx6a-parity", OWNER);
        try {
          const result = await mismatches(source, `frys ${target}`);
          wrong.push(...result.wrong);
          seen.push(...result.verdicts);
        } finally {
          await controls.unfreezeConnectorDurable(target, OWNER);
        }
      }
      for (const ref of source.revoke_refs) {
        await controls.revokeCredentialDurable(ref, "jx6a-parity", OWNER);
        try {
          const result = await mismatches(source, `tilbakekall ${ref}`);
          wrong.push(...result.wrong);
          seen.push(...result.verdicts);
        } finally {
          await controls.restoreCredentialDurable(ref, OWNER);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Alle fire utfall forekommer mange nok ganger, ellers har sammenligningen ikke prøvd noe.
    expect(seen.length).toBeGreaterThan(700);
    expect([...new Set(seen)].sort()).toEqual(["frozen", "null", "per_call", "revoked"]);
  }, 600_000);
});
