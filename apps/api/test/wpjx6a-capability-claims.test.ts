import { describe, expect, it } from "vitest";
import { composeSelfDiagnosis, renderSelfDiagnosisNo, type Observation } from "@jarvis/executive";
import { CONNECTOR_REGISTRY, type ConnectorStatus } from "@jarvis/tool-gateway";
import { annotateConnectorFacts, selfModelConnectorStatus } from "../src/self-model-connectors.ts";
import { buildSelfModelReaders, type SelfModelReaderDeps } from "../src/self-model-readers.ts";
import { productionDefinitions } from "./support/production-registry.ts";

/**
 * WP-JX6a (JX6-09): selvdiagnosen skal aldri presentere en revokert, pauset, usunn, ikke-bygget eller ikke-lesbar kapabilitet som virksom. Leserne kjøres med falske kilder
 * (ingen database): tilkoblings-, leverandør- og kontroll-leserne rører aldri poolen.
 */
const NOW = () => new Date("2026-10-07T10:30:00.000Z");

type ControlState = Awaited<ReturnType<SelfModelReaderDeps["controlState"]>>;
type ConnectorEntry = Awaited<ReturnType<SelfModelReaderDeps["connectorStatus"]>>[number];
type MeshProvider = ReturnType<SelfModelReaderDeps["meshStatus"]>["providers"][number];

const clear: ControlState = { kill_switch: { active: false }, frozen_connectors: [], revoked_credentials: [] };

const deps = (over: Partial<SelfModelReaderDeps> = {}): SelfModelReaderDeps => ({
  pool: { query: async () => ({ rows: [] }) } as never,
  tenantId: "tenant-claims",
  now: NOW,
  meshStatus: () => ({ providers: [] }),
  controlState: async () => clear,
  connectorStatus: async () => [],
  ...over
});

const conn = (id: string, over: Partial<ConnectorEntry> = {}): ConnectorEntry => ({ id, configured: true, health: { state: "healthy" }, ...over });

const connectorsOf = async (entries: ConnectorEntry[], state: ControlState | (() => Promise<ControlState>) = clear): Promise<Observation> =>
  (await buildSelfModelReaders(deps({ connectorStatus: async () => entries, controlState: typeof state === "function" ? state : async () => state })).connectors!()) as Observation;

const providersOf = async (providers: MeshProvider[], state: ControlState | (() => Promise<ControlState>) = clear): Promise<Observation[]> =>
  (await buildSelfModelReaders(deps({ meshStatus: () => ({ providers }), controlState: typeof state === "function" ? state : async () => state })).providers!()) as Observation[];

describe("JX6-09: tilkoblinger presenteres aldri som virksomme når de ikke er det", () => {
  it("tilbakekalt credential -> ikke OK, navngitt som tilbakekalt, aldri med i «er i orden»", async () => {
    const o = await connectorsOf([conn("slack", { revoke_refs: ["JARVIS_SLACK_BOT_TOKEN"] })], {
      ...clear,
      revoked_credentials: [{ credential_ref: "JARVIS_SLACK_BOT_TOKEN" }]
    });
    expect(o.status).toBe("DEGRADED");
    expect(o.detail).toContain("slack (nøkkel tilbakekalt)");
    expect(o.data).toMatchObject({ stopped: 1 });
  });

  it("pauset tilkobling (frys på connector-id eller verktøy-id) -> ikke OK og navngitt som pauset", async () => {
    const byConnector = await connectorsOf([conn("stripe", { freeze_targets: ["stripe", "finance_stripe"] })], { ...clear, frozen_connectors: [{ connector_id: "stripe" }] });
    const byTool = await connectorsOf([conn("stripe", { freeze_targets: ["stripe", "finance_stripe"] })], { ...clear, frozen_connectors: [{ connector_id: "finance_stripe" }] });
    for (const o of [byConnector, byTool]) {
      expect(o.status).toBe("DEGRADED");
      expect(o.detail).toContain("stripe (pauset av deg)");
    }
  });

  it("en frys av noe annet stopper ikke tilkoblingen", async () => {
    const o = await connectorsOf([conn("stripe", { freeze_targets: ["stripe", "finance_stripe"] })], { ...clear, frozen_connectors: [{ connector_id: "slack" }] });
    expect(o.status).toBe("OK");
  });

  it("kill switch på -> ingen tilkobling presenteres som i bruk", async () => {
    const o = await connectorsOf([conn("github"), conn("slack")], { ...clear, kill_switch: { active: true } });
    expect(o.status).toBe("DEGRADED");
    expect(o.detail).toContain("Kill switch");
    expect(o.data).toMatchObject({ stopped: 2 });
  });

  it("uleselige eierkontroller -> UNKNOWN, aldri OK", async () => {
    const o = await connectorsOf([conn("github")], async () => { throw new Error("connection refused password=hunter2"); });
    expect(o.status).toBe("UNKNOWN");
    expect(o.observed_at).toBeNull();
    expect(o.detail).not.toContain("hunter2");
  });

  it("ikke-bygget (planlagt) tilkobling teller aldri som konfigurert", async () => {
    const o = await connectorsOf([conn("homekit", { built: false, health: null }), conn("github")]);
    expect(o.data).toMatchObject({ known: 2, configured: 1 });
  });

  it("konfigurert tilkobling uten aktive verktøy sies å være uten verktøy, ikke i orden", async () => {
    const o = await connectorsOf([conn("zapier", { active: false, health: null })]);
    expect(o.detail).toContain("ingen aktive verktøy");
    expect(o.detail).toContain("zapier");
    expect(o.data).toMatchObject({ inactive: 1, never_called: 0 });
  });

  it("aldri kalt teller ikke de stansede med", async () => {
    const o = await connectorsOf([conn("notion", { health: null, revoke_refs: ["R"] }), conn("jira", { health: null })], {
      ...clear,
      revoked_credentials: [{ credential_ref: "R" }]
    });
    expect(o.data).toMatchObject({ never_called: 1, stopped: 1 });
  });

  it("mange stansede: fem navngis, resten telles («+N til»)", async () => {
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    const o = await connectorsOf(ids.map((id) => conn(id, { freeze_targets: [id] })), { ...clear, frozen_connectors: ids.map((id) => ({ connector_id: id })) });
    expect(o.detail).toContain("a5 (pauset av deg)");
    expect(o.detail).not.toContain("a6 (");
    expect(o.detail).toContain("(+2 til)");
    expect(o.data).toMatchObject({ stopped: 7 });
  });
});

describe("JX6-09: leverandører presenteres aldri som nåbare når de ikke er det", () => {
  const live = (provider: string, over: Partial<MeshProvider> = {}): MeshProvider => ({ provider, state: "LIVE", failures: 0, success: 3, ...over });

  it("tilbakekalt nøkkel leses LIVE (gatewayens bokføring kan være foreldet) -> DEGRADED, aldri «nåbar»", async () => {
    const [o] = await providersOf([live("anthropic")], { ...clear, revoked_credentials: [{ credential_ref: "ANTHROPIC_API_KEY" }] });
    expect(o!.status).toBe("DEGRADED");
    expect(o!.detail).not.toContain("nåbar");
  });

  it("frys av model:<leverandør> leses LIVE -> DEGRADED", async () => {
    const [o] = await providersOf([live("openai")], { ...clear, frozen_connectors: [{ connector_id: "model:openai" }] });
    expect(o!.status).toBe("DEGRADED");
    expect(o!.detail).not.toContain("nåbar");
  });

  it("konfigurert men aldri prøvd -> aldri «nåbar», helsen sies ukjent", async () => {
    const [o] = await providersOf([live("gemini", { state: "CONFIGURED", success: 0 })]);
    expect(o!.status).toBe("OK");
    expect(o!.detail).not.toContain("nåbar");
    expect(o!.detail).toContain("ukjent");
  });

  it("uleselige eierkontroller -> en ellers frisk leverandør er UNKNOWN, ikke «nåbar»", async () => {
    const [o] = await providersOf([live("anthropic")], async () => { throw new Error("db down"); });
    expect(o!.status).toBe("UNKNOWN");
    expect(o!.detail).not.toContain("nåbar");
  });

  it("uleselige kontroller skjuler aldri en kjent feil eller en ikke-konfigurert leverandør", async () => {
    const list = await providersOf([live("anthropic", { state: "UNAVAILABLE", failures: 4 }), live("kimi", { state: "NOT_CONFIGURED" })], async () => { throw new Error("db down"); });
    expect(list.map((o) => o.status)).toEqual(["DOWN", "OK"]);
  });

  it("ukjent tilstandsverdi -> UNKNOWN, aldri «nåbar»", async () => {
    const [o] = await providersOf([live("anthropic", { state: "SOMETHING_NEW" })]);
    expect(o!.status).toBe("UNKNOWN");
    expect(o!.detail).not.toContain("nåbar");
  });
});

describe("JX6-09: hele diagnoseteksten", () => {
  it("med alt stanset/tilbakekalt sier den aldri «jeg er frisk», og navnene står som stanset", async () => {
    const readers = buildSelfModelReaders(deps({
      meshStatus: () => ({ providers: [{ provider: "anthropic", state: "LIVE", failures: 0, success: 5 }] }),
      controlState: async () => ({ kill_switch: { active: false }, frozen_connectors: [{ connector_id: "model:anthropic" }], revoked_credentials: [{ credential_ref: "R-slack" }] }),
      connectorStatus: async () => [conn("slack", { revoke_refs: ["R-slack"] })]
    }));
    const d = await composeSelfDiagnosis({ readers: { providers: readers.providers!, connectors: readers.connectors!, controls: readers.controls! }, limitations: [], now: NOW });
    const text = renderSelfDiagnosisNo(d, { maxFindings: 20, includeLimitations: false });
    expect(d.overall).not.toBe("OK");
    expect(text).not.toContain("Jeg er frisk");
    expect(text).not.toContain("nåbar");
    expect(text).toContain("slack (nøkkel tilbakekalt)");
  });
});

describe("JX6-09: faktaene vakten bruker kommer fra connector-registeret og de registrerte verktøyene (samme stopp-regler som gatewayen)", () => {
  const tools = productionDefinitions();
  const statusOf = (id: string): ConnectorStatus => ({ id, display_name: id, category: "tool_gateway", configured: true, credentials: [], test_method: "live", health: null } as ConnectorStatus);
  const factOf = (id: string, defs = tools) => annotateConnectorFacts([statusOf(id)], defs)[0]!;

  it("en modellleverandør stoppes av model:<id> og av sin egen nøkkel (slik ModelGateway leser det)", () => {
    const f = factOf("anthropic");
    expect(f.built).toBe(true);
    expect(f.active).toBe(true);
    expect(f.freeze_targets).toEqual(["model:anthropic"]);
    expect(f.revoke_refs).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("en tilkobling stoppes av egen id og verktøy-idene sine, og av hele credential-gruppen (også valgfrie refs, slik gatewayen gjør)", () => {
    const f = factOf("google_calendar");
    expect(f.active).toBe(true);
    expect(f.freeze_targets).toContain("google_calendar");
    expect(f.freeze_targets).toContain("calendar");
    const def = CONNECTOR_REGISTRY.find((c) => c.id === "google_calendar")!;
    for (const ref of [...def.credential_refs, ...(def.optional_credential_refs ?? [])]) expect(f.revoke_refs).toContain(ref);
  });

  it("uten registrert verktøy er en bygget tilkobling ikke aktiv; en planlagt er ikke bygget", () => {
    expect(factOf("slack", []).active).toBe(false);
    expect(factOf("slack").active).toBe(true);
    expect(factOf("homekit").built).toBe(false);
  });

  it("en id som ikke finnes i registeret påstås aldri bygget eller aktiv", () => {
    const f = factOf("finnes_ikke");
    expect(f).toMatchObject({ built: false, active: false });
  });

  it("selfModelConnectorStatus beriker listConnectorStatus fra gatewayen (alle registrerte tilkoblinger)", async () => {
    const gateway = { hasSecret: async (ref: string) => ref === "JARVIS_SLACK_BOT_TOKEN", health: new Map(), list: () => tools };
    const list = await selfModelConnectorStatus(gateway as never);
    expect(list.map((c) => c.id).sort()).toEqual(CONNECTOR_REGISTRY.map((c) => c.id).sort());
    const slack = list.find((c) => c.id === "slack")!;
    expect(slack).toMatchObject({ configured: true, built: true, active: true });
    expect(slack.revoke_refs).toContain("JARVIS_SLACK_BOT_TOKEN");
  });
});
