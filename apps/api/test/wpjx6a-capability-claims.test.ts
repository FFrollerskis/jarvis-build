import { describe, expect, it } from "vitest";
import { ExecutiveService, composeSelfDiagnosis, connectorOwnerStop, renderSelfDiagnosisNo, type ConnectorSource, type Observation } from "@jarvis/executive";
import { CONNECTOR_REGISTRY, type ConnectorStatus } from "@jarvis/tool-gateway";
import { createRevokeTargetResolver } from "../src/owner-control-targets.ts";
import { annotateConnectorFacts, connectorStopFacts, selfModelConnectorStatus } from "../src/self-model-connectors.ts";
import { buildSelfModelReaders, type SelfModelReaderDeps } from "../src/self-model-readers.ts";
import { productionDefinitions } from "./support/production-registry.ts";

/**
 * WP-JX6a (JX6-09): selvdiagnosen skal aldri presentere en revokert, pauset, usunn, ikke-bygget eller ikke-lesbar kapabilitet som virksom. Leserne kjøres med falske kilder
 * (ingen database): tilkoblings-, leverandør- og kontroll-leserne rører aldri poolen. «Stanset» betyr at gatewayens regel nekter HVER handling; handlingene her er syntetiske.
 */
const NOW = () => new Date("2026-10-07T10:30:00.000Z");

type ControlState = Awaited<ReturnType<SelfModelReaderDeps["controlState"]>>;
type ConnectorAction = ConnectorSource["actions"][number];
type MeshProvider = ReturnType<SelfModelReaderDeps["meshStatus"]>["providers"][number];

const clear: ControlState = { kill_switch: { active: false }, frozen_connectors: [], revoked_credentials: [] };
const frozen = (...ids: string[]): ControlState => ({ ...clear, frozen_connectors: ids.map((connector_id) => ({ connector_id })) });
const revoked = (...refs: string[]): ControlState => ({ ...clear, revoked_credentials: refs.map((credential_ref) => ({ credential_ref })) });

const deps = (over: Partial<SelfModelReaderDeps> = {}): SelfModelReaderDeps => ({
  pool: { query: async () => ({ rows: [] }) } as never,
  tenantId: "tenant-claims",
  now: NOW,
  meshStatus: () => ({ providers: [] }),
  controlState: async () => clear,
  connectorStatus: async () => [],
  ...over
});

const act = (tool_id: string, action = "read", over: Partial<ConnectorAction> = {}): ConnectorAction => ({ tool_id, action, credential_ref: `${tool_id}_REF`, ...over });
const conn = (id: string, over: Partial<ConnectorSource> = {}): ConnectorSource => ({
  id, configured: true, health: { state: "healthy" }, built: true, active: true, model_provider: false,
  freeze_targets: [id], revoke_refs: [`${id}_REF`], partial_revoke_refs: [], actions: [act(id)], ...over
});
/** Verktøyløs tilkobling: ingen registrert handling, derfor aldri kalt og aldri målt. */
const toolless = (id: string, over: Partial<ConnectorSource> = {}): ConnectorSource => conn(id, { active: false, actions: [], health: null, ...over });
/** Syntetisk tilkobling med to verktøy (for delvis stopp). */
const demo = (over: Partial<ConnectorSource> = {}): ConnectorSource =>
  conn("demo", { freeze_targets: ["demo", "demo_read", "demo_write"], revoke_refs: ["demo_read_REF", "demo_write_REF"], actions: [act("demo_read", "list"), act("demo_write", "send")], ...over });

const connectorsOf = async (entries: ConnectorSource[], state: ControlState | (() => Promise<ControlState>) = clear): Promise<Observation> =>
  (await buildSelfModelReaders(deps({ connectorStatus: async () => entries, controlState: typeof state === "function" ? state : async () => state })).connectors!()) as Observation;

const providersOf = async (providers: MeshProvider[], state: ControlState | (() => Promise<ControlState>) = clear): Promise<Observation[]> =>
  (await buildSelfModelReaders(deps({ meshStatus: () => ({ providers }), controlState: typeof state === "function" ? state : async () => state })).providers!()) as Observation[];

describe("JX6-09: tilkoblinger presenteres aldri som virksomme når de ikke er det", () => {
  it("tilbakekalt credential -> ikke OK, navngitt som tilbakekalt, aldri med i «er i orden»", async () => {
    const slack = conn("slack", { revoke_refs: ["JARVIS_SLACK_BOT_TOKEN"], actions: [act("slack", "post", { credential_ref: "JARVIS_SLACK_BOT_TOKEN" })] });
    const o = await connectorsOf([slack], revoked("JARVIS_SLACK_BOT_TOKEN"));
    expect(o.status).toBe("DEGRADED");
    expect(o.detail).toContain("er stanset av deg (verktøykall nektes): slack (nøkkel tilbakekalt).");
    expect(o.data).toMatchObject({ stopped: 1, partly_stopped: 0 });
  });

  it("pauset tilkobling (frys på connector-id eller verktøy-id) -> ikke OK og navngitt som pauset", async () => {
    const pay = conn("pay", { freeze_targets: ["pay", "finance_pay"], actions: [act("finance_pay", "refund", { connector_ids_for: () => ["pay"] })] });
    for (const state of [frozen("pay"), frozen("finance_pay")]) {
      const o = await connectorsOf([pay], state);
      expect(o.status).toBe("DEGRADED");
      expect(o.detail).toContain("er stanset av deg (verktøykall nektes): pay (pauset av deg).");
    }
  });

  it("frys-aliaser virker som i gatewayen (en frys av github stopper også git)", async () => {
    const o = await connectorsOf([conn("git")], frozen("github"));
    expect(o.detail).toContain("er stanset av deg (verktøykall nektes): git (pauset av deg).");
  });

  it("en frys av noe annet stopper ikke tilkoblingen", async () => {
    const o = await connectorsOf([conn("pay")], frozen("slack"));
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
    const o = await connectorsOf([toolless("homekit", { built: false }), conn("github")]);
    expect(o.data).toMatchObject({ known: 2, configured: 1 });
  });

  it("konfigurert tilkobling uten aktive verktøy sies å være uten verktøy, ikke i orden", async () => {
    const o = await connectorsOf([toolless("zapier")]);
    expect(o.detail).toContain("ingen aktive verktøy");
    expect(o.detail).toContain("zapier");
    expect(o.data).toMatchObject({ inactive: 1, never_called: 0 });
  });

  it("aldri kalt teller ikke de stansede med", async () => {
    const o = await connectorsOf([conn("notion", { health: null }), conn("jira", { health: null })], revoked("notion_REF"));
    expect(o.data).toMatchObject({ never_called: 1, stopped: 1 });
  });

  it("mange stansede: fem navngis, resten telles («+N til»)", async () => {
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    const o = await connectorsOf(ids.map((id) => conn(id)), frozen(...ids));
    expect(o.detail).toContain("a5 (pauset av deg)");
    expect(o.detail).not.toContain("a6 (");
    expect(o.detail).toContain("(+2 til)");
    expect(o.data).toMatchObject({ stopped: 7 });
  });
});

describe("JX6-09: «stanset» sies bare når hver handling nektes", () => {
  it("bare noen handlinger nektes -> delvis stanset med det som fortsatt virker, aldri «stanset av deg»", async () => {
    for (const [state, reason] of [[frozen("demo_write"), "pauset av deg"], [revoked("demo_write_REF"), "nøkkel tilbakekalt"]] as const) {
      const o = await connectorsOf([demo()], state);
      expect(o.status).toBe("DEGRADED");
      expect(o.detail).toContain(`1 av 1 konfigurerte tilkoblinger er bare delvis stanset: demo (${reason}; fortsatt tillatt: demo_read.list).`);
      expect(o.detail).not.toContain("stanset av deg");
      expect(o.data).toMatchObject({ stopped: 0, partly_stopped: 1 });
    }
  });

  it("en delvis eller uvirksomt stanset tilkobling teller ikke som stanset: usunn og aldri kalt telles fortsatt", async () => {
    // Delvis stanset (ett av to verktøy) og rettet mot tilkoblingen uten at noen handling nektes.
    for (const state of [frozen("demo_write"), frozen("demo")]) {
      const sick = await connectorsOf([demo({ health: { state: "auth_failed" } })], state);
      expect(sick.detail).toContain("1 av 1 konfigurerte tilkoblinger er ikke friske sist de ble brukt: demo (auth_failed).");
      expect(sick.data).toMatchObject({ stopped: 0, partly_stopped: 1, failing: 1, never_called: 0 });
      const untried = await connectorsOf([demo({ health: null })], state);
      expect(untried.detail).toContain("1 av 1 er aldri kalt siden oppstart (helse ukjent for dem).");
      expect(untried.data).toMatchObject({ stopped: 0, partly_stopped: 1, failing: 0, never_called: 1 });
    }
  });

  it("alle handlinger nektes av hver sine mål -> helt stanset", async () => {
    const o = await connectorsOf([demo()], { ...frozen("demo_write"), revoked_credentials: [{ credential_ref: "demo_read_REF" }] });
    expect(o.detail).toContain("er stanset av deg (verktøykall nektes): demo (nøkkel tilbakekalt, pauset av deg).");
  });

  it("rettet mot tilkoblingen uten at noen handling nektes -> aldri «stanset», men heller aldri «i orden»", async () => {
    const o = await connectorsOf([demo()], frozen("demo"));
    expect(o.status).toBe("DEGRADED");
    expect(o.detail).toContain("har din pause eller tilbakekalling uten at noen handling stoppes helt: demo (pauset av deg; fortsatt tillatt: demo_read.list, demo_write.send).");
    expect(o.detail).not.toContain("stanset av deg");
    expect(o.detail).not.toContain("nektes");
  });

  it("velges referansen per kall, påstås handlingen aldri stanset", async () => {
    const source = conn("relay", { actions: [act("relay", "send", { credential_ref_resolver: async () => null })] });
    const o = await connectorsOf([source], revoked("relay_REF"));
    expect(o.detail).toContain("relay (nøkkel tilbakekalt; avgjøres per kall: relay.send)");
    expect(o.detail).not.toContain("stanset av deg");
    expect(connectorOwnerStop(source, { frozen: new Set(), revoked: new Set(["relay_REF"]) })).toMatchObject({ scope: "none", allowed: [], per_call: ["relay.send"] });
    // Frys på verktøyet nektes uansett referanse.
    expect(connectorOwnerStop(source, { frozen: new Set(["relay"]), revoked: new Set() })).toMatchObject({ scope: "all" });
  });

  it("ingenting rettet mot tilkoblingen, eller ingen handlinger å stanse -> ingen stopp", () => {
    expect(connectorOwnerStop(demo(), { frozen: new Set(), revoked: new Set() })).toBeNull();
    expect(connectorOwnerStop(toolless("zapier"), { frozen: new Set(["zapier"]), revoked: new Set() })).toBeNull();
  });

  it("modellleverandør stoppes av egne mål og nøkler (ModelGateway, ikke handling for handling)", async () => {
    const model = conn("anthropic", { model_provider: true, actions: [], freeze_targets: ["model:anthropic"], revoke_refs: ["ANTHROPIC_API_KEY"] });
    const o = await connectorsOf([model], revoked("ANTHROPIC_API_KEY"));
    expect(o.detail).toContain("er stanset av deg (kall i modellrutingen nektes): anthropic (nøkkel tilbakekalt).");
    const mixed = await connectorsOf([model, conn("pay")], { ...revoked("ANTHROPIC_API_KEY"), frozen_connectors: [{ connector_id: "pay" }] });
    expect(mixed.detail).toContain("er stanset av deg (verktøykall og kall i modellrutingen nektes): ");
  });

  it("når tilbakekallingen ikke når hver leser: delvis stanset med forbeholdet, aldri helt stanset", async () => {
    const source = conn("relay", { revoke_refs: ["relay_REF"], partial_revoke_refs: ["relay_REF"] });
    const o = await connectorsOf([source], revoked("relay_REF"));
    expect(o.detail).toContain("1 av 1 konfigurerte tilkoblinger er bare delvis stanset: relay (nøkkel tilbakekalt; tilbakekallingen når ikke alle lesere).");
    expect(o.detail).not.toContain("stanset av deg");
    expect(o.data).toMatchObject({ stopped: 0, partly_stopped: 1 });
    const model = conn("anthropic", { model_provider: true, actions: [], freeze_targets: ["model:anthropic"], revoke_refs: ["relay_REF"], partial_revoke_refs: ["relay_REF"] });
    const m = await connectorsOf([model], revoked("relay_REF"));
    expect(m.detail).toContain("er bare delvis stanset: anthropic (nøkkel tilbakekalt; tilbakekallingen når ikke alle lesere).");
    expect(m.detail).not.toContain("stanset av deg");
    // Forbeholdet gjelder bare et tilbakekall: en pause alene stanser fortsatt helt.
    expect(connectorOwnerStop(source, { frozen: new Set(["relay"]), revoked: new Set() })).toMatchObject({ scope: "all", incomplete: false });
    expect(connectorOwnerStop(model, { frozen: new Set(["model:anthropic"]), revoked: new Set() })).toMatchObject({ scope: "all", incomplete: false });
  });
});

describe("JX6-09: samlet status krever minst én målt frisk tilkobling", () => {
  it("kun aldri kalte -> UNKNOWN uten observasjonstid, og de telles", async () => {
    const o = await connectorsOf([conn("a", { health: null }), conn("b", { health: null })]);
    expect(o.status).toBe("UNKNOWN");
    expect(o.observed_at).toBeNull();
    expect(o.detail).toBe("2 konfigurerte tilkoblinger: 2 aldri kalt siden oppstart (helse ukjent for dem).");
  });

  it("kun verktøyløse -> DEGRADED, og teksten antyder ikke at de er kalt", async () => {
    const o = await connectorsOf([toolless("zapier")]);
    expect(o.status).toBe("DEGRADED");
    expect(o.detail).toBe("1 konfigurert tilkobling, ingen målt friske. 1 av 1 konfigurerte har ingen aktive verktøy i denne installasjonen: zapier.");
  });

  it("én målt frisk er nok til OK; verktøyløse og aldri kalte nevnes hver for seg", async () => {
    const o = await connectorsOf([conn("a"), conn("b", { health: null }), toolless("c")]);
    expect(o.status).toBe("OK");
    expect(o.detail).toContain("3 konfigurerte tilkoblinger: 1 målt frisk og 1 aldri kalt siden oppstart (helse ukjent for dem).");
    expect(o.detail).toContain("1 av 3 konfigurerte har ingen aktive verktøy");
  });

  it("aldri kalte nevnes også når noe er stanset eller usunt", async () => {
    const o = await connectorsOf([conn("a", { health: { state: "auth_failed" } }), conn("b", { health: null }), conn("c", { health: null })], frozen("c"));
    expect(o.status).toBe("DEGRADED");
    expect(o.detail).toContain("1 av 3 er aldri kalt siden oppstart (helse ukjent for dem).");
  });

  it("ingen konfigurert -> OK (ingenting å måle)", async () => {
    const o = await connectorsOf([conn("a", { configured: false })]);
    expect(o).toMatchObject({ status: "OK", detail: "Ingen tilkoblinger er konfigurert." });
  });
});

describe("JX6-09: leverandører presenteres aldri som nåbare når de ikke er det", () => {
  const live = (provider: string, over: Partial<MeshProvider> = {}): MeshProvider => ({ provider, state: "LIVE", failures: 0, success: 3, ...over });

  it("tilbakekalt nøkkel leses LIVE (gatewayens bokføring kan være foreldet) -> DEGRADED, aldri «nåbar»", async () => {
    const [o] = await providersOf([live("anthropic")], revoked("ANTHROPIC_API_KEY"));
    expect(o!.status).toBe("DEGRADED");
    expect(o!.detail).not.toContain("nåbar");
  });

  it("frys av model:<leverandør> leses LIVE -> DEGRADED", async () => {
    const [o] = await providersOf([live("openai")], frozen("model:openai"));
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
      controlState: async () => ({ kill_switch: { active: false }, frozen_connectors: [{ connector_id: "model:anthropic" }], revoked_credentials: [{ credential_ref: "slack_REF" }] }),
      connectorStatus: async () => [conn("slack")]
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
    expect(f).toMatchObject({ built: true, active: true, model_provider: true, actions: [] });
    expect(f.freeze_targets).toEqual(["model:anthropic"]);
    expect(f.revoke_refs).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("en tilkobling får egen id og verktøy-idene sine som frys-mål, hele credential-gruppen (også valgfrie refs) og de registrerte handlingene", () => {
    const f = factOf("google_calendar");
    expect(f.active).toBe(true);
    expect(f.model_provider).toBe(false);
    expect(f.freeze_targets).toContain("google_calendar");
    expect(f.freeze_targets).toContain("calendar");
    const def = CONNECTOR_REGISTRY.find((c) => c.id === "google_calendar")!;
    for (const ref of [...def.credential_refs, ...(def.optional_credential_refs ?? [])]) expect(f.revoke_refs).toContain(ref);
    expect(f.actions.length).toBeGreaterThan(0);
    expect(f.actions.every((a) => a.tool_id === "calendar")).toBe(true);
  });

  it("uten registrert verktøy er en bygget tilkobling ikke aktiv; en planlagt er ikke bygget", () => {
    expect(factOf("slack", [])).toMatchObject({ active: false, actions: [] });
    expect(factOf("slack").active).toBe(true);
    expect(factOf("homekit").built).toBe(false);
  });

  it("en id som ikke finnes i registeret påstås aldri bygget eller aktiv", () => {
    const f = factOf("finnes_ikke");
    expect(f).toMatchObject({ built: false, active: false });
  });

  it("selvdiagnosen og tilbakekallingssvaret sier det samme: refene der svaret merker en lesevei tilbakekallet ikke når, er nøyaktig de som gir delvis stopp", () => {
    const resolve = createRevokeTargetResolver({ tools: () => tools });
    const facts = connectorStopFacts(tools);
    for (const f of facts) {
      const marked = f.revoke_refs.filter((ref) => {
        const answer = resolve(ref);
        return answer.ok && answer.enforced_by.some((by) => by.startsWith("IKKE:"));
      });
      expect([...f.partial_revoke_refs].sort(), f.id).toEqual([...marked].sort());
    }
    expect(facts.some((f) => f.partial_revoke_refs.length > 0)).toBe(true);
  });

  it("statusverktøyet leser ikke hvelvet mer enn uten eierkontrollene, verken når noe er stanset eller ikke", async () => {
    const read: string[] = [];
    const gateway = { hasSecret: async (ref: string) => (read.push(ref), true), health: new Map(), list: () => tools };
    const github = CONNECTOR_REGISTRY.find((c) => c.id === "github")!;
    const own = [...github.credential_refs, ...(github.optional_credential_refs ?? [])];
    const readsOf = async (stop?: { revoked: string[] }) => {
      read.length = 0;
      const ownerStop = stop && { snapshot: async () => ({ frozen: new Set<string>(), revoked: new Set(stop.revoked) }), connectors: () => connectorStopFacts(gateway.list()) };
      await new ExecutiveService(gateway as never, ownerStop ? { ownerStop } : {}).getConnectorStatus(["github"]);
      return [...read].sort();
    };
    const plain = await readsOf();
    expect(plain).toEqual([...own].sort());
    expect(await readsOf({ revoked: [] })).toEqual(plain);
    expect(await readsOf({ revoked: [own[0]!] })).toEqual(plain);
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
