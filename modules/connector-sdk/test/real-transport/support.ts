import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { containsSecret, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  ToolGateway, createClassCPipeline, defaultClassCAdapters,
  type ClassDNotification, type ClassDNotifier, type ToolDefinition, type ToolGatewayOptions
} from "@jarvis/tool-gateway";
import type { ConnectorManifest } from "../../src/index.ts";
import {
  createObservations, createRealTransportBridge, scaleDefinitions, runConnectorContract, secretShapes,
  type AdapterIdentity, type BridgeCompensation, type ContractReport, type Observations, type ProviderWorld, type RealTransportBridge, type TransportClass
} from "../../src/testing.ts";

/**
 * WP-I2a: delt oppsett for `real_transport`-testene: embedded Postgres (RLS-rolle som i produksjon), en EKTE `ToolGateway` i to moduser, identitetene kittet trenger, og resultattabellen.
 * Kun leverandøren er falsk (`ProviderWorld` i SDK-et); transporten, gatewayen, ledgeren, revisjonen og klasse D-kjeden er de ekte.
 *
 * MODUSENE (gateway-OPTIONS, aldri prosess-miljø, så ingenting avhenger av hvor testen kjøres):
 *  - `default` = produksjonsstandard slik `apps/api/src/main.ts` konstruerer gatewayen med ALLE flagg AV: klasse D-pipelinen (`enforce`) og eier-bindingen er alltid på; T1 (`requestDigestMode`) er `off`; klasse C-pipelinen er ikke satt.
 *  - `strictest` = default + T1 `enforce` (nøkkelkrav og nyttelast-digest) + klasse C-pipelinen `enforce` med standardadapterne + klasse C-utvidelsene (lesehandlingene for readback).
 * Forskjellen mellom dem er HVA SOM MÅ SLÅS PÅ I DRIFT før `proven` beskriver drift. Ikke slått på her (ingen flaggbar for GitHub/Cloudflare): ConnectionGate (MC6a), org-skrivevakten og org-hemmelighetene (organisasjons-credentials).
 */

export type GatewayMode = "default" | "strictest";
export const GATEWAY_MODES: readonly GatewayMode[] = ["default", "strictest"];

export const TENANT_A = "tenant-i2a-a";
export const TENANT_B = "tenant-i2a-b";
export const OWNER = "person-i2a-owner";
export const FOREIGN = "person-i2a-foreign";
const DELEGATION = "delegation-i2a";

export interface BridgeDatabase {
  adminPool: pg.Pool;
  appPool: pg.Pool;
  stop(): Promise<void>;
}

export async function startBridgeDatabase(): Promise<BridgeDatabase> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-i2a-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  const adminPool = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_i2a LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_i2a");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT_A}','I2A A','person'), ('${TENANT_B}','I2A B','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner'), ('${FOREIGN}','Foreign');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT_A}'), ('${FOREIGN}','${TENANT_B}');
  `);
  const appPool = createPool({ ...base, user: "jarvis_i2a", password: "pw2" });
  return { adminPool, appPool, stop: async () => { await appPool.end(); await adminPool.end(); await leased.stop(); } };
}

export const identities = {
  owner: { tenant_id: TENANT_A, person_id: OWNER },
  foreign_tenant: { tenant_id: TENANT_B, person_id: FOREIGN },
  delegated: { tenant_id: TENANT_A, person_id: OWNER, delegated: true },
  delegated_approved: { tenant_id: TENANT_A, person_id: OWNER, delegated: true, approved: true }
} as const satisfies Record<string, AdapterIdentity>;

/** `authStrength` er `active` som standard; en connector med `step_up_required` på noen handlinger (GitHub, Cloudflare) kjører med `signed` (enhetssignert økt, kanal `api` = eier-kanal) for alle identitetene. */
export function toIdentityContext(identity: AdapterIdentity, authStrength: "active" | "signed" = "active"): IdentityContext {
  return {
    person_id: identity.person_id, tenant_id: identity.tenant_id, memory_space_id: "personal", session_id: "sess-i2a", device_id: "dev-i2a", channel: "api", auth_strength: authStrength,
    ...(identity.delegated === true ? { delegation_id: DELEGATION } : {})
  };
}

/** Syntetisk kanarifugl bygget ved kjøring: en lang tilfeldig, ikke-leverandørformet streng som aldri skal dukke opp i logg, revisjon, varsler eller svar. */
export function makeCanary(): string {
  return ["canary", "i2a", randomBytes(9).toString("hex")].join("-");
}

export interface BridgeRecipe {
  manifest: ConnectorManifest;
  world: ProviderWorld;
  /** Hvilke ekte transportklasser definisjonene kan ha. */
  transportClasses: readonly TransportClass[];
  /** Bygger de produksjonsformede definisjonene med de ekte transportene (uskalert). */
  definitions(mode: GatewayMode): ToolDefinition[];
  credentialRef: string;
  sampleParameters: Record<string, Record<string, JsonValue>>;
  compensations: Record<string, BridgeCompensation>;
  /** Økt-styrken identitetene får (utelatt = `active`). Skrivehandlinger med `step_up_required` krever `signed`. */
  authStrength?: "active" | "signed";
  /** Avvik fra produksjon oppskriften selv har (utover skalert frist/rate og verdenens egne): ordrett til `bridge.deviations`. */
  deviations?: readonly string[];
}

export interface BuiltBridge {
  bridge: RealTransportBridge;
  gateway: ToolGateway;
  observations: Observations;
  canary: string;
  mode: GatewayMode;
  options: ToolGatewayOptions;
}

/** Real timeout (ms) gatewayen får i broen: kittets virtuelle fristfeil (T*10) skal slå ut mot en liten ekte frist (se `real-transport.ts`, AVVIK FRA PRODUKSJON). */
export const BRIDGE_TIMEOUT_MS = 1_000;
export const BRIDGE_RATE_PER_MINUTE = 1_000_000;

export function gatewayOptionsFor(mode: GatewayMode, notifier: ClassDNotifier): ToolGatewayOptions {
  const common: ToolGatewayOptions = {
    classDPipeline: { enforce: true, notifier },
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [TENANT_A], internalRefs: new Set<string>() },
    requestDigestMode: "off"
  };
  if (mode === "default") return common;
  return { ...common, requestDigestMode: "enforce", classCPipeline: createClassCPipeline({ mode: "enforce", adapters: defaultClassCAdapters() }) };
}

export async function buildBridge(db: BridgeDatabase, recipe: BridgeRecipe, mode: GatewayMode): Promise<BuiltBridge> {
  const observations = createObservations();
  const canary = makeCanary();
  const killSwitch = new KillSwitch();
  const authority = { owner_person_id: OWNER, owner_tenants: [TENANT_A] };
  const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch, authority });
  const controls = new OwnerControls(killSwitch, db.appPool, authority);
  const notifier: ClassDNotifier = {
    ready: () => true,
    notify: async (n: ClassDNotification) => { observations.notifications.push(JSON.stringify(n)); }
  };
  const options = gatewayOptionsFor(mode, notifier);
  const secrets = { name: "i2a-canary", get: async (ref: string): Promise<string | null> => (ref === recipe.credentialRef ? canary : null) };
  const gateway = new ToolGateway(db.appPool, policy, secrets, controls, undefined, options);
  const definitions = scaleDefinitions(recipe.definitions(mode), { timeoutMs: BRIDGE_TIMEOUT_MS, ratePerMinute: BRIDGE_RATE_PER_MINUTE });
  for (const d of definitions) gateway.register(d);
  const bridge = await createRealTransportBridge({
    manifest: recipe.manifest, gateway, definitions, transportClasses: recipe.transportClasses, world: recipe.world,
    sql: db.adminPool, controls, ownerPersonId: OWNER, credentialRef: recipe.credentialRef, credentialCanary: canary, identities,
    toIdentityContext: (identity) => toIdentityContext(identity, recipe.authStrength), sampleParameters: recipe.sampleParameters, compensations: recipe.compensations, observations,
    classCExtensions: mode === "strictest", modeLabel: mode,
    ...(recipe.deviations !== undefined ? { recipeDeviations: recipe.deviations } : {})
  });
  return { bridge, gateway, observations, canary, mode, options };
}

export interface MatrixRow { id: string; level: string; status: string; detail: string }

/** Resultattabellen (27 sjekker): id, nivå, utfall og kort årsak. */
export function matrixOf(report: ContractReport): MatrixRow[] {
  return report.checks.map((c) => ({ id: c.id, level: c.level, status: c.status, detail: [c.detail ?? "", ...(c.subjects ?? [])].filter((s) => s.length > 0).join(" | ").slice(0, 2400) }));
}

/** Akseptansen (Appendiks B) som én linje `id=status ...` i rapportens rekkefølge. */
export function acceptanceOf(report: ContractReport): string {
  return report.acceptance.items.map((i) => `${i.id}=${i.status}`).join(" ");
}

/** Feilende sjekker (id -> «N brudd», kittets egen tekst) og hoppede sjekker (id -> årsak), for å feste resultatet. */
export function summaryOf(report: ContractReport): { failed: Record<string, string>; skipped: Record<string, string> } {
  const failed: Record<string, string> = {};
  const skipped: Record<string, string> = {};
  for (const c of report.checks) {
    if (c.status === "fail") failed[c.id] = c.detail ?? "";
    else if (c.status === "skip") skipped[c.id] = c.detail ?? "";
  }
  return { failed, skipped };
}

export function formatMatrix(connector: string, mode: GatewayMode, report: ContractReport): string {
  const lines = [`# ${connector} [${mode}] adapter_kind=${report.adapter_kind} passed=${report.passed} failed=${report.failed} skipped=${report.skipped}`];
  for (const row of matrixOf(report)) lines.push(`${row.status.toUpperCase().padEnd(4)} ${row.level} ${row.id}${row.status === "pass" ? "" : ` :: ${row.detail}`}`);
  const items = report.acceptance.items.map((i) => `${i.id}=${i.status}`).join(" ");
  lines.push(`ACCEPTANCE ${items}`);
  return lines.join("\n");
}

/** Hvor (revisjon/logg/varsel) og med hvilken form credential eller hemmelighetsformer dukket opp (kun for diagnose: teksten rundt treffet, aldri selve verdien). */
export function leakFindings(built: BuiltBridge): string[] {
  const shapes = secretShapes();
  const out: string[] = [];
  const sources: Array<[string, readonly string[]]> = [["audit", built.observations.audit], ["log", built.observations.logs], ["notification", built.observations.notifications]];
  for (const [source, lines] of sources) {
    lines.forEach((line, index) => {
      const hits: string[] = [];
      if (line.includes(built.canary)) hits.push("canary");
      shapes.forEach((s, i) => { if (line.includes(s)) hits.push(`shape#${i}`); });
      if (hits.length === 0 && containsSecret(line)) hits.push("containsSecret");
      if (hits.length === 0) return;
      let snippet = line;
      for (const literal of [built.canary, ...shapes]) snippet = snippet.split(literal).join("<MATCH>");
      out.push(`${source}[${index}] ${hits.join(",")} :: ${snippet.slice(0, 700)}`);
    });
  }
  return out;
}

export async function runBridgeContract(db: BridgeDatabase, recipe: BridgeRecipe, mode: GatewayMode): Promise<{ built: BuiltBridge; report: ContractReport }> {
  const built = await buildBridge(db, recipe, mode);
  const report = await runConnectorContract(recipe.manifest, built.bridge.adapter);
  return { built, report };
}
