import type { CredentialAgeSource, MeasuredCredentialAge } from "@jarvis/self-modification";
import type { ConnectorStatus } from "@jarvis/tool-gateway";
import type { EvolutionContext, EvolutionSourceDeps } from "../../src/evolution-source.ts";

/**
 * WP-MC6a (K7): batteriet av EV-17-innganger som baseline-fixturen (`fixtures/wpmc6a-ev17-main-baseline.json`) er tatt opp mot. Fixturen er produsert av `credentialsSection` slik den var på `origin/main` (81b36cda) FØR denne pakken rørte den (se `generatedFrom` i filen), og testen
 * `wpmc6a-evolution-connection-status.test.ts` kjører SAMME batteri mot dagens kode og krever `toEqual` (flagg AV/uten rader: byte-lik tekst). Batteriet er rene data (ingen database, ingen verdi). Endres batteriet, MÅ fixturen tas opp på nytt fra main (aldri fra dagens kode).
 */
export const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

export const connector = (id: string, configured: boolean, health: ConnectorStatus["health"] = null, credentials: string[] = [], optional: string[] = []): ConnectorStatus =>
  ({
    id, display_name: id, category: "integration" as never, configured, credentials: credentials.map((ref) => ({ ref, configured })), optional_credentials: optional.map((ref) => ({ ref, configured })), test_method: "presence_only", health
  }) as ConnectorStatus;
export const healthy = { state: "healthy", at: NOW.toISOString() };
export const unauthorized = { state: "unauthorized", at: NOW.toISOString() };

export function age(over: Partial<MeasuredCredentialAge> = {}): MeasuredCredentialAge {
  return { ref: "github", status: "ok", phase: "none", risk_class: "C", age_days: 10, max_age_days: 90, deadline: iso(NOW.getTime() + 80 * DAY), soon_hours: 14 * 24, rows: 1, ...over };
}

export function depsOf(connectors: unknown, extra: { credentialAges?: CredentialAgeSource; connectionStatus?: unknown } = {}): EvolutionSourceDeps {
  return {
    pool: { query: async () => ({ rows: [], rowCount: 0 }) } as never, tenantId: "t1", now: () => NOW, env: {}, ev0Status: () => null, slo: async () => ({}) as never, connectors: async () => connectors as never,
    killSwitchActive: async () => false, mesh: () => ({}) as never, ...(extra.credentialAges !== undefined ? { credentialAges: extra.credentialAges } : {}), ...(extra.connectionStatus !== undefined ? { connectionStatus: extra.connectionStatus as never } : {})
  } as EvolutionSourceDeps;
}
export const ctxOf = (d: EvolutionSourceDeps): EvolutionContext => ({ pool: d.pool, tenantId: d.tenantId, now: NOW, env: d.env ?? {}, deps: d, shared: {} });

const ageSource = (answer: unknown): CredentialAgeSource => ({ measure: async () => answer as never });
const throwing = (message: string): CredentialAgeSource => ({ measure: async () => { throw new Error(message); } });

const world = (): ConnectorStatus[] => [
  connector("github", true, healthy, ["JARVIS_GITHUB_TOKEN"]), connector("gmail", true, unauthorized, ["JARVIS_EMAIL_TOKEN"]), connector("notion", true, null), connector("slack", false, null), connector("stripe", true, healthy)
];

export interface BatteryCase {
  readonly name: string;
  readonly connectors: unknown;
  readonly credentialAges?: CredentialAgeSource;
}

export const BATTERY: readonly BatteryCase[] = [
  { name: "world_no_source", connectors: world() },
  { name: "world_empty_age_map", connectors: world(), credentialAges: ageSource(new Map()) },
  { name: "world_age_due_soon_github", connectors: world(), credentialAges: ageSource(new Map([["github", age({ ref: "github", status: "due_soon", age_days: 80, deadline: iso(NOW.getTime() + 10 * DAY) })]])) },
  { name: "world_age_unconfigured_slack", connectors: world(), credentialAges: ageSource(new Map([["slack", age({ ref: "slack", status: "overdue", age_days: 100, deadline: iso(NOW.getTime() - 10 * DAY) })]])) },
  { name: "world_age_source_throws", connectors: world(), credentialAges: throwing("boom secret-like-9f8e7d6c5b4a") },
  { name: "world_age_source_not_a_map", connectors: world(), credentialAges: ageSource({ github: age() }) },
  { name: "world_age_source_bad_shape", connectors: world(), credentialAges: ageSource(new Map([["github", { ref: "github", status: "nope" }]])) },
  { name: "all_healthy", connectors: [connector("github", true, healthy), connector("stripe", true, healthy), connector("notion", true, healthy)] },
  { name: "all_healthy_empty_age_map", connectors: [connector("github", true, healthy), connector("stripe", true, healthy)], credentialAges: ageSource(new Map()) },
  { name: "none_configured", connectors: [connector("github", false), connector("gmail", false), connector("slack", false)] },
  { name: "all_no_health", connectors: [connector("github", true, null), connector("notion", true, null)] },
  { name: "empty_list", connectors: [] },
  { name: "not_an_array", connectors: null },
  { name: "oauth_ids", connectors: [connector("google_calendar", true, unauthorized), connector("microsoft_outlook", true, healthy), connector("dropbox", true, null), connector("plain_api", true, unauthorized)] },
  { name: "optional_credentials", connectors: [connector("github", true, healthy, ["JARVIS_GITHUB_TOKEN"], ["JARVIS_GITHUB_APP_PRIVATE_KEY"]), connector("gmail", true, healthy, ["JARVIS_EMAIL_TOKEN"], ["JARVIS_GOOGLE_CLIENT_ID"])] },
  {
    name: "twelve_mixed",
    connectors: Array.from({ length: 12 }, (_, i) => connector(`svc_${i}`, i % 3 !== 0, i % 4 === 0 ? unauthorized : i % 4 === 1 ? healthy : null, i % 2 === 0 ? [`JARVIS_SVC_${i}_TOKEN`] : []))
  },
  { name: "unknown_age_key", connectors: world(), credentialAges: ageSource(new Map([["not_a_connector", age({ ref: "not_a_connector" })]])) }
];
