import { describe, expect, it } from "vitest";
import { CONNECTOR_REGISTRY, type OwnerStopSnapshot, type ToolGateway } from "@jarvis/tool-gateway";
import type { IdentityContext } from "@jarvis/contracts";
import { ExecutiveService, type ExecutiveServiceOptions } from "../src/service.ts";
import { ExecutiveTransport } from "../src/transport.ts";
import { shapeCapabilityStatusForCloud } from "../src/finance-withheld.ts";
import { summarizeCapabilityStatusNo, summarizeConnectorStatusNo } from "../src/status-summary.ts";
import type { ConnectorSource } from "../src/self-model/capability-claims.ts";

/**
 * WP-JX6a: `get_capability_status` og `get_connector_status` presenterer ikke det eierens pause eller tilbakekall nekter. Dommen er gatewayens egen regel (`actionOwnerStop`), handling for handling;
 * «stanset» bare når hver handling nektes. Definisjonene er syntetiske.
 */
const identity: IdentityContext = { person_id: "p", tenant_id: "t", memory_space_id: "business", session_id: "s", device_id: "d", channel: "web", auth_strength: "active" };

const def = (tool_id: string, action: string, credential_ref: string) => ({ tool_id, action, credential_ref, capability_class: "A" });
const DEFINITIONS = [def("demo", "read", "R_DEMO_A"), def("demo", "write", "R_DEMO_B"), def("other", "ping", "R_OTHER")];
const gateway = (): ToolGateway => ({
  list: () => DEFINITIONS,
  hasSecret: async () => true,
  health: new Map([["demo", { state: "healthy", at: "2026-10-07T10:00:00.000Z" }], ["other", { state: "healthy", at: "2026-10-07T10:00:00.000Z" }]])
}) as unknown as ToolGateway;

const snapshot = (frozen: string[] = [], revoked: string[] = []): OwnerStopSnapshot => ({ frozen: new Set(frozen), revoked: new Set(revoked) });
const source = (id: string, actions: ConnectorSource["actions"], refs: string[] = actions.map((a) => a.credential_ref)): ConnectorSource => ({
  id, configured: true, health: null, built: true, active: actions.length > 0, model_provider: false, freeze_targets: [id, ...actions.map((a) => a.tool_id)], revoke_refs: refs, partial_revoke_refs: [], actions
});
/** Ekte connector-id-er (lista kommer fra registeret), syntetiske handlinger. */
const SOURCES = [
  source("github", [{ tool_id: "demo_a", action: "read", credential_ref: "R1" }]),
  source("gmail", [{ tool_id: "demo_b", action: "read", credential_ref: "R2" }, { tool_id: "demo_b", action: "write", credential_ref: "R3" }])
];
const nameOf = (id: string): string => CONNECTOR_REGISTRY.find((c) => c.id === id)!.display_name;

const service = (ownerStop?: ExecutiveServiceOptions["ownerStop"]) => new ExecutiveService(gateway(), ownerStop ? { ownerStop } : {});
const withStop = (s: OwnerStopSnapshot) => service({ snapshot: async () => s, connectors: () => SOURCES });
const unreadable = () => service({ snapshot: async () => { throw new Error("password=hunter2"); }, connectors: () => SOURCES });

describe("get_capability_status", () => {
  it("stansede handlinger står ikke som brukbare; hele verktøy og delvis stopp navngis", async () => {
    const status = await withStop(snapshot(["other"], ["R_DEMO_B"])).getCapabilityStatus();
    expect(status.chat_accessible_tools.map((t) => [t.tool_id, t.actions])).toEqual([["demo", ["read"]]]);
    expect(status.stopped_by_owner).toEqual([{ tool_id: "demo", actions: ["write"], all: false }, { tool_id: "other", actions: ["ping"], all: true }]);
    expect(status.connector_health.map((h) => h.tool_id)).toEqual(["demo"]);
    const text = summarizeCapabilityStatusNo(status);
    expect(text).toContain("Stanset av deg (verktøykall nektes): other.");
    expect(text).toContain("Delvis stanset av deg: demo (virker fortsatt: read).");
    expect(text).toContain("Verktøy jeg kan bruke i chat: 1 tilkoblet.");
  });

  it("uten noe rettet mot verktøyene er svaret uendret; uleselige kontroller sies, uten feiltekst", async () => {
    const clear = await withStop(snapshot()).getCapabilityStatus();
    expect(clear).not.toHaveProperty("stopped_by_owner");
    expect(clear).not.toHaveProperty("owner_controls_unreadable");
    expect(clear.chat_accessible_tools).toHaveLength(2);
    expect(await service().getCapabilityStatus()).toEqual(clear);

    const blind = await unreadable().getCapabilityStatus();
    expect(blind.owner_controls_unreadable).toBe(true);
    expect(summarizeCapabilityStatusNo(blind)).toContain("Jeg kan ikke lese eierkontrollene");
    expect(JSON.stringify(blind)).not.toContain("hunter2");
  });

  it("skyutgaven uten finans filtrerer også listen over stansede verktøy", async () => {
    const status = await withStop(snapshot(["other"])).getCapabilityStatus();
    const shaped = shapeCapabilityStatusForCloud({ ...status, stopped_by_owner: [...status.stopped_by_owner!, { tool_id: "finance_stripe", actions: ["submit_refund"], all: true }] });
    expect(shaped.stopped_by_owner?.map((t) => t.tool_id)).toEqual(["other"]);
  });
});

describe("get_connector_status", () => {
  it("helt stanset står ikke som satt opp og brukbar; delvis stanset sier hva som fortsatt virker", async () => {
    const report = await withStop(snapshot([], ["R1", "R3"])).getConnectorStatus();
    const byId = new Map(report.connectors.map((c) => [c.id, c]));
    expect(byId.get("github")?.owner_stop).toMatchObject({ scope: "all", revoked: true, frozen: false });
    expect(byId.get("gmail")?.owner_stop).toMatchObject({ scope: "some", allowed: ["demo_b.read"] });
    expect(report.connectors.filter((c) => c.owner_stop !== undefined)).toHaveLength(2);

    const text = summarizeConnectorStatusNo(report.connectors, report.owner_controls_unreadable);
    const n = report.connectors.length;
    expect(text).toContain(`${n - 1} av ${n} tilkoblinger er satt opp og ikke stanset (1 stanset av deg).`);
    expect(text).toContain(`Stanset av deg (verktøykall nektes): ${nameOf("github")} (nøkkel tilbakekalt).`);
    expect(text).toContain(`Delvis stanset av deg: ${nameOf("gmail")} (nøkkel tilbakekalt; fortsatt tillatt: demo_b.read).`);
    expect(text.split("\n").find((line) => line.startsWith("Satt opp:"))).not.toContain(nameOf("github"));
  });

  it("et tilbakekall som ikke når alle lesere vises som delvis stanset MED forbeholdet i teksten, aldri uten det", async () => {
    const github = { ...source("github", [{ tool_id: "demo_a", action: "read", credential_ref: "R1" }]), partial_revoke_refs: ["R1"] };
    const transport = new ExecutiveTransport(service({ snapshot: async () => snapshot([], ["R1"]), connectors: () => [github] }));
    const data = (await transport.invoke("get_connector_status", {}, "cred", { identity })).data as { connectors: Array<{ id: string; owner_stop?: { scope: string; incomplete: boolean } }>; summary_no: string };
    expect(data.connectors.find((c) => c.id === "github")?.owner_stop).toMatchObject({ scope: "some", incomplete: true });
    expect(data.summary_no).toContain(`Delvis stanset av deg: ${nameOf("github")} (nøkkel tilbakekalt; tilbakekallingen når ikke alle lesere).`);
    expect(data.summary_no).not.toContain("Stanset av deg (");
  });

  it("uleselige kontroller sies i teksten gjennom verktøyet; uten kobling er svaret uendret", async () => {
    const transport = new ExecutiveTransport(unreadable());
    const data = (await transport.invoke("get_connector_status", {}, "cred", { identity })).data as { owner_controls_unreadable?: boolean; summary_no: string };
    expect(data.owner_controls_unreadable).toBe(true);
    expect(data.summary_no).toContain("Jeg kan ikke lese eierkontrollene");
    const plain = await service().getConnectorStatus();
    expect(plain).not.toHaveProperty("owner_controls_unreadable");
    expect(plain.connectors.every((c) => c.owner_stop === undefined)).toBe(true);
  });
});
