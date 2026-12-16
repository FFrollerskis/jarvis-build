import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CONNECTION_AUDIT_TYPES, CONNECTION_DENIAL_CODES, CONNECTION_ENVIRONMENTS, CONNECTION_EVENT_REASONS, CONNECTION_EVENT_REASON_PAIRS, CONNECTION_EVENT_TRIPLES, CONNECTION_EVENT_TYPES, CONNECTION_MODES, CONNECTION_REASON_CODES,
  CONNECTION_STATUSES, CONNECTION_STOPPING_DENIAL_CODES, CONNECTION_TRANSITIONS, PROVIDER_GATED_FUNCTIONS, PROVIDER_VERIFICATION_EVENT_REASONS, PROVIDER_VERIFICATION_EVENT_TRIPLES, PROVIDER_VERIFICATION_EVENT_TYPES, PROVIDER_VERIFICATION_STATUSES,
  PROVIDER_VERIFICATION_TRANSITIONS, ConnectionSignalSchema, buildConnectorCatalog, clientSafeConnectionReason, connectionDegradeReasonFromSecretRef, connectionEventTypeFor, connectionReasonAllowed, connectionVerificationExpired,
  connectionOverlapWarnings, connectionsConfigProblems, connectionsMode, connectorIdsForCall, connectorToolIds, decideConnectionAccess, effectiveVerificationStatus, isConnectionTransition, isPersonDataClass, isProviderVerificationTransition, planConnectionSweep,
  providerVerificationBlocks, providerVerificationEventTypeFor, providerVerificationReasonAllowed, validateConnectionRegistration,
  type ConnectionActionClass, type ConnectionCandidate, type ConnectionRow, type ConnectionStatus, type ProviderVerificationRow
} from "../src/index.ts";
import { CONNECTION_ACCOUNT_LABEL_RE } from "../src/index.ts";

/**
 * WP-MC6a (K1-K6): REN logikk i `packages/contracts/src/connections.ts` - flagg, lukkede lister, overgangstabellene (uten hull), registreringsreglene, katalogregelen (hvilke connectorer et kall treffer), provider-verifiseringens evaluator, tilgangsbeslutningen (sannhetstabell),
 * sveipplanen og navnevaktene. Alt er deterministisk; ingen I/O.
 */
const NOW = new Date("2026-12-10T12:00:00.000Z");
const T = "tenant-a";
let seq = 0;
const code26 = (n: number): string => `${"a".repeat(24)}${"abcdefghijklmnopqrstuvwxyz234567"[n % 32]}${"a"}`;

const row = (over: Partial<ConnectionRow> = {}): ConnectionRow => ({
  connection_id: `conn_${code26(++seq)}`, tenant_id: T, environment: "prod", mode: "organization_owned", connector_id: "stripe", account_label: "main", secret_ref_id: `sref_${code26(seq)}`, scopes: [], status: "active",
  data_class: "BUSINESS_CONFIDENTIAL", delegated_person_id: null, verification_status: "verified", verified_at: "2026-12-01T00:00:00.000Z", verification_expires_at: null, created_by: "system:test", created_at: "2026-12-01T00:00:00.000Z",
  status_changed_at: "2026-12-01T00:00:00.000Z", ...over
});
const pv = (over: Partial<ProviderVerificationRow> = {}): ProviderVerificationRow => ({
  verification_id: `pver_${code26(++seq)}`, tenant_id: T, provider: "openai", kind: "legal", status: "passed", evidence_ref: "doc:1", blocks: ["ai_data_egress", "delegated_person_data"], verified_at: "2026-12-01T00:00:00.000Z", expires_at: null,
  created_by: "system:test", created_at: "2026-12-01T00:00:00.000Z", status_changed_at: "2026-12-01T00:00:00.000Z", ...over
});

describe("flagg (K9): eksakt off|observe|enforce", () => {
  it("usatt, tom streng og off er off; observe/enforce slår på; alt annet er off (og en OPPSTARTSFEIL via connectionsConfigProblems)", () => {
    expect(connectionsMode({})).toBe("off");
    expect(connectionsMode({ JARVIS_MC_CONNECTIONS: "" })).toBe("off");
    expect(connectionsMode({ JARVIS_MC_CONNECTIONS: "off" })).toBe("off");
    expect(connectionsMode({ JARVIS_MC_CONNECTIONS: "observe" })).toBe("observe");
    expect(connectionsMode({ JARVIS_MC_CONNECTIONS: "enforce" })).toBe("enforce");
    for (const bad of ["Observe", "ENFORCE", " observe", "observe ", "true", "1", "on", "enforced", "observe,enforce", "enable", "OFF", "Off", " off", "off ", "false", "0", "disabled"]) {
      expect(connectionsMode({ JARVIS_MC_CONNECTIONS: bad }), bad).toBe("off");
      expect(connectionsConfigProblems({ JARVIS_MC_CONNECTIONS: bad, JARVIS_ENV: "prod" }), bad).toEqual(["connections_mode_invalid"]);
    }
  });

  it("AV (usatt/tom/off) har ingen konfigurasjonsproblemer uansett miljø; PÅ krever et lukket JARVIS_ENV", () => {
    for (const mode of [undefined, "", "off"]) for (const env of [undefined, "", "production", "x"]) expect(connectionsConfigProblems({ JARVIS_MC_CONNECTIONS: mode, JARVIS_ENV: env })).toEqual([]);
    for (const mode of ["observe", "enforce"]) {
      expect(connectionsConfigProblems({ JARVIS_MC_CONNECTIONS: mode })).toEqual(["connections_environment_missing"]);
      expect(connectionsConfigProblems({ JARVIS_MC_CONNECTIONS: mode, JARVIS_ENV: "" })).toEqual(["connections_environment_missing"]);
      for (const bad of ["production", "Prod", " prod", "dev ", "test"]) expect(connectionsConfigProblems({ JARVIS_MC_CONNECTIONS: mode, JARVIS_ENV: bad }), bad).toEqual(["connections_environment_invalid"]);
      for (const env of CONNECTION_ENVIRONMENTS) expect(connectionsConfigProblems({ JARVIS_MC_CONNECTIONS: mode, JARVIS_ENV: env })).toEqual([]);
    }
  });
});

describe("lukkede lister og overgangstabellen (uten hull)", () => {
  it("listene er nøyaktig de i planen/brief", () => {
    expect([...CONNECTION_ENVIRONMENTS]).toEqual(["dev", "staging", "prod", "recovery"]);
    expect([...CONNECTION_MODES]).toEqual(["organization_owned", "delegated_user", "restricted_finance", "ai_provider"]);
    expect([...CONNECTION_STATUSES]).toEqual(["pending", "active", "degraded", "suspended", "revoked", "retired"]);
    expect([...PROVIDER_VERIFICATION_STATUSES]).toEqual(["not_started", "pending", "passed", "failed", "expired", "waived"]);
    expect([...PROVIDER_GATED_FUNCTIONS]).toEqual(["ai_data_egress", "delegated_person_data"]);
  });

  it("overgangstabellen for tilkoblinger: HVERT av de 36 parene er enten lovlig eller ikke (17 lovlige), `retired` er terminal og `revoked` kan kun avvikles", () => {
    const legal = ["pending>active", "pending>suspended", "pending>revoked", "pending>retired", "active>degraded", "active>suspended", "active>revoked", "active>retired", "degraded>active", "degraded>suspended", "degraded>revoked", "degraded>retired",
      "suspended>pending", "suspended>active", "suspended>revoked", "suspended>retired", "revoked>retired"];
    const found: string[] = [];
    for (const from of CONNECTION_STATUSES) for (const to of CONNECTION_STATUSES) {
      const ok = isConnectionTransition(from, to);
      expect(connectionEventTypeFor(from, to) !== null, `${from}>${to}`).toBe(ok);
      if (ok) found.push(`${from}>${to}`);
    }
    expect(found.sort()).toEqual([...legal].sort());
    expect(CONNECTION_TRANSITIONS.retired).toEqual([]);
    expect(CONNECTION_TRANSITIONS.revoked).toEqual(["retired"]);
    for (const status of CONNECTION_STATUSES) expect(isConnectionTransition(status, status), `${status} selv-overgang`).toBe(false);
    expect(isConnectionTransition("constructor" as never, "active")).toBe(false);
    expect(isConnectionTransition("active", "__proto__" as never)).toBe(false);
  });

  it("hendelsestypen for hver overgang (gyllen tabell), og opprettelsen er alltid registered til pending", () => {
    const golden: Record<string, string> = {
      "pending>active": "activated", "pending>suspended": "suspended", "pending>revoked": "revoked", "pending>retired": "retired", "active>degraded": "degraded", "active>suspended": "suspended", "active>revoked": "revoked", "active>retired": "retired",
      "degraded>active": "recovered", "degraded>suspended": "suspended", "degraded>revoked": "revoked", "degraded>retired": "retired", "suspended>pending": "resumed", "suspended>active": "resumed", "suspended>revoked": "revoked", "suspended>retired": "retired", "revoked>retired": "retired"
    };
    for (const [pair, type] of Object.entries(golden)) {
      const [from, to] = pair.split(">") as [ConnectionStatus, ConnectionStatus];
      expect(connectionEventTypeFor(from, to), pair).toBe(type);
    }
    expect(connectionEventTypeFor(null, "pending")).toBe("registered");
    for (const to of CONNECTION_STATUSES) if (to !== "pending") expect(connectionEventTypeFor(null, to), `null>${to}`).toBeNull();
  });

  it("hendelsestrippler: 34 unike (17 statusovergangene + registrering + 16 ikke-statushendelser) og hver type har en lukket årsaksliste som er en delmengde av årsakskodene", () => {
    expect(CONNECTION_EVENT_TRIPLES).toHaveLength(34);
    expect(new Set(CONNECTION_EVENT_TRIPLES).size).toBe(34);
    expect(CONNECTION_EVENT_TRIPLES.filter((t) => t.startsWith(">"))).toEqual([">pending:registered"]);
    expect(CONNECTION_EVENT_TRIPLES.filter((t) => /^(\w+)>\1:/.test(t))).toHaveLength(16);
    for (const type of CONNECTION_EVENT_TYPES) {
      expect(CONNECTION_EVENT_REASONS[type].length, type).toBeGreaterThan(0);
      for (const reason of CONNECTION_EVENT_REASONS[type]) expect((CONNECTION_REASON_CODES as readonly string[]).includes(reason), `${type}:${reason}`).toBe(true);
    }
    // hver årsakskode brukes av minst én hendelsestype (ingen død kode), og parene er unike
    for (const reason of CONNECTION_REASON_CODES) expect(CONNECTION_EVENT_TYPES.some((t) => (CONNECTION_EVENT_REASONS[t] as readonly string[]).includes(reason)), reason).toBe(true);
    expect(new Set(CONNECTION_EVENT_REASON_PAIRS).size).toBe(CONNECTION_EVENT_REASON_PAIRS.length);
  });

  it("årsaken må høre til hendelsestypen: en tilbakekalling kan aldri bære «verified», og ukjente verdier avvises", () => {
    expect(connectionReasonAllowed("revoked", "leak")).toBe(true);
    expect(connectionReasonAllowed("revoked", "verified")).toBe(false);
    expect(connectionReasonAllowed("verified", "verified")).toBe(true);
    expect(connectionReasonAllowed("verified", "verification_failed")).toBe(false);
    expect(connectionReasonAllowed("suspended", "org_offboarding")).toBe(false);
    expect(connectionReasonAllowed("revoked", "org_offboarding")).toBe(true);
    expect(connectionReasonAllowed("suspended", "org_suspended")).toBe(true);
    expect(connectionReasonAllowed("constructor" as never, "x")).toBe(false);
    for (const junk of [undefined, null, 1, {}, "", "LEAK"]) expect(connectionReasonAllowed("revoked", junk)).toBe(false);
  });

  it("provider-verifisering: 36 par, 14 lovlige, hendelsestyper og årsaker som i planen", () => {
    const found: string[] = [];
    for (const from of PROVIDER_VERIFICATION_STATUSES) for (const to of PROVIDER_VERIFICATION_STATUSES) {
      const ok = isProviderVerificationTransition(from, to);
      expect(providerVerificationEventTypeFor(from, to) !== null, `${from}>${to}`).toBe(ok);
      if (ok) found.push(`${from}>${to}`);
    }
    expect(found).toHaveLength(14);
    expect(providerVerificationEventTypeFor(null, "not_started")).toBe("seeded");
    for (const to of PROVIDER_VERIFICATION_STATUSES) if (to !== "not_started") expect(providerVerificationEventTypeFor(null, to)).toBeNull();
    expect(providerVerificationEventTypeFor("not_started", "pending")).toBe("started");
    for (const from of ["passed", "failed", "expired", "waived"] as const) expect(providerVerificationEventTypeFor(from, "pending"), from).toBe("rerun");
    expect(PROVIDER_VERIFICATION_EVENT_TRIPLES).toHaveLength(15);
    expect(providerVerificationReasonAllowed("rerun", "region_changed")).toBe(true);
    expect(providerVerificationReasonAllowed("rerun", "seeded")).toBe(false);
    expect(providerVerificationReasonAllowed("waived", "waived_by_owner")).toBe(true);
    for (const type of PROVIDER_VERIFICATION_EVENT_TYPES) expect(PROVIDER_VERIFICATION_EVENT_REASONS[type].length, type).toBeGreaterThan(0);
    expect(PROVIDER_VERIFICATION_TRANSITIONS.passed).toEqual(["pending", "expired", "failed"]);
  });
});

describe("registrering (K2/K3): ren validering", () => {
  const base = { tenant_id: T, environment: "prod", mode: "organization_owned", connector_id: "slack", account_label: "team_bot", data_class: "BUSINESS_CONFIDENTIAL" };
  const catalog = buildConnectorCatalog([
    { id: "slack", category: "tool_gateway", credential_refs: ["JARVIS_SLACK_BOT_TOKEN"], tool_ids: ["slack"] },
    { id: "stripe", category: "finance", credential_refs: ["JARVIS_STRIPE_SECRET_KEY"], tool_ids: ["finance_stripe"] },
    { id: "gmail", category: "tool_gateway", credential_refs: ["JARVIS_EMAIL_TOKEN"], tool_ids: ["email"] },
    { id: "openai", category: "model_provider", credential_refs: ["OPENAI_API_KEY"], tool_ids: [] }
  ]);

  it("en gyldig registrering gir normalisert verdi (scopes tom liste, ingen ref, ingen person)", () => {
    const res = validateConnectionRegistration(base, catalog);
    expect(res).toEqual({ ok: true, value: { ...base, secret_ref_id: null, scopes: [], delegated_person_id: null } });
  });

  it("alle problemkoder er nåbare, og flere problemer returneres samlet (kun koder)", () => {
    const p = (input: Record<string, unknown>, cat = catalog): readonly string[] => {
      const res = validateConnectionRegistration(input, cat);
      return res.ok ? [] : res.problems;
    };
    expect(p({ ...base, bogus: 1 })).toEqual(["input_invalid"]);
    expect(p({ ...base, environment: "production" })).toEqual(["input_invalid"]);
    expect(p({ ...base, account_label: "Person@example.invalid" })).toEqual(["input_invalid"]);
    expect(p({ ...base, account_label: "telefon_4791234567" })).toEqual(["account_label_invalid"]);
    expect(p({ ...base, scopes: ["a", "a"] })).toEqual(["scopes_duplicate"]);
    expect(p({ ...base, scopes: ["bad scope"] })).toEqual(["input_invalid"]);
    expect(p({ ...base, scopes: Array.from({ length: 33 }, (_, i) => `s${i}`) })).toEqual(["input_invalid"]);
    expect(p({ ...base, mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE" })).toEqual(["delegated_person_required"]);
    expect(p({ ...base, mode: "delegated_user", connector_id: "gmail", data_class: "PUBLIC_OR_LOW_SENSITIVITY", delegated_person_id: "p-1" })).toEqual(["delegated_data_class_invalid"]);
    expect(p({ ...base, delegated_person_id: "p-1" })).toEqual(["delegated_person_forbidden"]);
    expect(p({ ...base, mode: "ai_provider", connector_id: "openai", delegated_person_id: "p-1" })).toEqual(["delegated_person_forbidden"]);
    expect(p({ ...base, mode: "restricted_finance", connector_id: "stripe", data_class: "PRIVATE" })).toEqual(["finance_data_class_invalid"]);
    expect(p({ ...base, connector_id: "unknown_thing" })).toEqual(["connector_unknown"]);
    expect(p({ ...base, connector_id: "stripe", mode: "organization_owned", data_class: "BUSINESS_CONFIDENTIAL" })).toEqual(["connector_mode_mismatch"]);
    expect(p({ ...base, connector_id: "slack", mode: "restricted_finance", data_class: "SECRET_RESTRICTED" })).toEqual(["connector_mode_mismatch"]);
    expect(p({ ...base, mode: "delegated_user", connector_id: "nope", data_class: "PUBLIC_OR_LOW_SENSITIVITY", scopes: ["a", "a"] }).slice().sort()).toEqual(["connector_unknown", "delegated_data_class_invalid", "delegated_person_required", "scopes_duplicate"]);
  });

  it("finans er alltid restricted_finance + SECRET_RESTRICTED (begge veier), og uten katalog kontrolleres kun formen", () => {
    expect(validateConnectionRegistration({ ...base, mode: "restricted_finance", connector_id: "stripe", data_class: "SECRET_RESTRICTED" }, catalog).ok).toBe(true);
    expect(validateConnectionRegistration({ ...base, connector_id: "whatever_thing" }).ok).toBe(true);
    expect(validateConnectionRegistration({ ...base, mode: "restricted_finance", connector_id: "whatever_thing", data_class: "SECRET_RESTRICTED" }).ok).toBe(true);
    expect(validateConnectionRegistration({ ...base, mode: "restricted_finance", connector_id: "whatever_thing", data_class: "PRIVATE" }).ok).toBe(false);
  });

  it("en delegert tilkobling med person og persondata er gyldig; ai_provider kan ha hvilken som helst datakasse", () => {
    expect(validateConnectionRegistration({ ...base, mode: "delegated_user", connector_id: "gmail", data_class: "PRIVATE", delegated_person_id: "p-1", scopes: ["https://www.googleapis.com/auth/gmail.readonly"] }, catalog).ok).toBe(true);
    for (const dc of ["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL", "SECRET_RESTRICTED"]) expect(validateConnectionRegistration({ ...base, mode: "ai_provider", connector_id: "openai", data_class: dc }, catalog).ok, dc).toBe(true);
  });

  it("persondata-nivå: alt utenom PUBLIC_OR_LOW_SENSITIVITY", () => {
    expect(isPersonDataClass("PUBLIC_OR_LOW_SENSITIVITY")).toBe(false);
    for (const dc of ["PRIVATE", "BUSINESS_CONFIDENTIAL", "SECRET_RESTRICTED"]) expect(isPersonDataClass(dc)).toBe(true);
    for (const junk of [undefined, null, "S3", "", 3]) expect(isPersonDataClass(junk)).toBe(false);
  });
});

describe("katalogen (K4, A1): hvilke connectorer treffer et kall", () => {
  const catalog = buildConnectorCatalog(
    [
      { id: "google_calendar", category: "tool_gateway", credential_refs: ["JARVIS_GOOGLE_TOKEN", "JARVIS_GOOGLE_CLIENT_ID"], tool_ids: ["calendar", "google_calendar"] },
      { id: "google_drive", category: "tool_gateway", credential_refs: ["JARVIS_GOOGLE_TOKEN", "JARVIS_GOOGLE_CLIENT_ID"], tool_ids: ["drive", "google_drive"] },
      { id: "gmail", category: "tool_gateway", credential_refs: ["JARVIS_EMAIL_TOKEN"], tool_ids: ["email"] },
      { id: "stripe", category: "finance", credential_refs: ["JARVIS_STRIPE_SECRET_KEY"], tool_ids: ["finance_stripe"] },
      { id: "home_assistant", category: "tool_gateway", credential_refs: ["JARVIS_HA_TOKEN"], tool_ids: ["home-assistant"] }
    ],
    ["JARVIS_BUSINESS_INTERNAL_TOKEN"]
  );

  it("(2) en ref hos nøyaktig én connector gir den, uavhengig av verktøyet", () => {
    expect(connectorIdsForCall(catalog, { tool_id: "email", credential_ref: "JARVIS_EMAIL_TOKEN" })).toEqual(["gmail"]);
    expect(connectorIdsForCall(catalog, { tool_id: "support", credential_ref: "JARVIS_EMAIL_TOKEN" })).toEqual(["gmail"]);
    expect(connectorIdsForCall(catalog, { tool_id: "finance", credential_ref: "JARVIS_STRIPE_SECRET_KEY" })).toEqual(["stripe"]);
  });

  it("(3) en delt ref skilles på verktøyet; påstår ingen verktøyet, treffes ALLE (fail closed), sortert", () => {
    expect(connectorIdsForCall(catalog, { tool_id: "calendar", credential_ref: "JARVIS_GOOGLE_TOKEN" })).toEqual(["google_calendar"]);
    expect(connectorIdsForCall(catalog, { tool_id: "drive", credential_ref: "JARVIS_GOOGLE_TOKEN" })).toEqual(["google_drive"]);
    expect(connectorIdsForCall(catalog, { tool_id: "other", credential_ref: "JARVIS_GOOGLE_TOKEN" })).toEqual(["google_calendar", "google_drive"]);
  });

  it("(1) en intern markør treffer aldri, selv om verktøyet er påstått; (4) en ukjent ref faller tilbake på verktøyet", () => {
    expect(connectorIdsForCall(catalog, { tool_id: "email", credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN" })).toEqual([]);
    expect(connectorIdsForCall(catalog, { tool_id: "home-assistant", credential_ref: "JARVIS_SOMETHING_ELSE" })).toEqual(["home_assistant"]);
    expect(connectorIdsForCall(catalog, { tool_id: "docker", credential_ref: "JARVIS_DOCKER_BIN" })).toEqual([]);
    expect(connectorIdsForCall(catalog, { tool_id: "", credential_ref: "" })).toEqual([]);
  });

  it("verktøy-id-er per connector, ukjent connector gir tom liste, og en duplikat connector-id er en feil", () => {
    expect(connectorToolIds(catalog, "google_calendar")).toEqual(["calendar", "google_calendar"]);
    expect(connectorToolIds(catalog, "nope")).toEqual([]);
    expect(() => buildConnectorCatalog([{ id: "a_b", category: "x", credential_refs: [], tool_ids: [] }, { id: "a_b", category: "x", credential_refs: [], tool_ids: [] }])).toThrow("connector_catalog_duplicate_id");
  });
});

describe("provider-verifisering (K6): evaluatoren", () => {
  const q = (over: Partial<{ provider: string; fn: "ai_data_egress" | "delegated_person_data"; now: Date }> = {}) => ({ tenant_id: T, provider: "openai", fn: "ai_data_egress" as const, now: NOW, ...over });

  it("ingen rad for provideren = sperret (no_verification, fail closed); rader for andre providere/tenanter teller ikke", () => {
    expect(providerVerificationBlocks([], q())).toEqual({ blocked: true, reason: "no_verification" });
    expect(providerVerificationBlocks([pv({ provider: "anthropic" })], q())).toEqual({ blocked: true, reason: "no_verification" });
    expect(providerVerificationBlocks([pv({ tenant_id: "tenant-b" })], q())).toEqual({ blocked: true, reason: "no_verification" });
  });

  it("kun relevante funksjoner sperres: en rad som ikke oppgir funksjonen sperrer den ikke (D-MC-18)", () => {
    const rows = [pv({ status: "pending", blocks: ["ai_data_egress"] })];
    expect(providerVerificationBlocks(rows, q({ fn: "ai_data_egress" }))).toEqual({ blocked: true, reason: "pending" });
    expect(providerVerificationBlocks(rows, q({ fn: "delegated_person_data" }))).toEqual({ blocked: false });
  });

  it("passed og waived blokkerer ikke; not_started/pending/failed/expired blokkerer", () => {
    for (const status of ["passed", "waived"] as const) expect(providerVerificationBlocks([pv({ status })], q()), status).toEqual({ blocked: false });
    for (const status of ["not_started", "pending", "failed", "expired"] as const) expect(providerVerificationBlocks([pv({ status })], q()), status).toEqual({ blocked: true, reason: status });
  });

  it("utløpt = blokkerer igjen: passed/waived med en frist ≤ nå er expired; en frist i fremtiden holder; en frist som ikke lar seg tolke er utløpt; grensen er eksklusiv", () => {
    expect(effectiveVerificationStatus({ status: "passed", expires_at: "2026-12-10T11:59:59.999Z" }, NOW)).toBe("expired");
    expect(effectiveVerificationStatus({ status: "passed", expires_at: "2026-12-10T12:00:00.000Z" }, NOW)).toBe("expired");
    expect(effectiveVerificationStatus({ status: "passed", expires_at: "2026-12-10T12:00:00.001Z" }, NOW)).toBe("passed");
    expect(effectiveVerificationStatus({ status: "waived", expires_at: "2026-12-10T11:00:00.000Z" }, NOW)).toBe("expired");
    expect(effectiveVerificationStatus({ status: "passed", expires_at: "ikke en dato" }, NOW)).toBe("expired");
    expect(effectiveVerificationStatus({ status: "pending", expires_at: "2020-01-01T00:00:00.000Z" }, NOW)).toBe("pending");
    expect(providerVerificationBlocks([pv({ status: "passed", expires_at: "2026-12-01T00:00:00.000Z" })], q())).toEqual({ blocked: true, reason: "expired" });
    expect(() => effectiveVerificationStatus({ status: "passed", expires_at: null }, new Date("x"))).toThrow(RangeError);
  });

  it("ALLE relevante rader må være godkjent (juridisk OG teknisk), og den mest alvorlige årsaken oppgis (failed > expired > pending > not_started)", () => {
    const legal = pv({ kind: "legal", status: "passed" });
    const technical = pv({ kind: "technical", status: "pending" });
    expect(providerVerificationBlocks([legal, technical], q())).toEqual({ blocked: true, reason: "pending" });
    expect(providerVerificationBlocks([legal, pv({ kind: "technical", status: "passed" })], q())).toEqual({ blocked: false });
    expect(providerVerificationBlocks([pv({ status: "not_started" }), pv({ kind: "technical", status: "pending" })], q())).toEqual({ blocked: true, reason: "pending" });
    expect(providerVerificationBlocks([pv({ status: "expired" }), pv({ kind: "technical", status: "pending" })], q())).toEqual({ blocked: true, reason: "expired" });
    expect(providerVerificationBlocks([pv({ status: "failed" }), pv({ kind: "technical", status: "expired" })], q())).toEqual({ blocked: true, reason: "failed" });
  });
});

describe("tilgangsbeslutningen (K4): sannhetstabell", () => {
  const input = (candidates: ConnectionCandidate[], over: Partial<Parameters<typeof decideConnectionAccess>[0]> = {}): Parameters<typeof decideConnectionAccess>[0] => ({
    candidates, action_class: "B", person_id: "p-owner", provider_rows: [], now: NOW, ...over
  });
  const c = (over: Partial<ConnectionRow> = {}, facts?: ConnectionCandidate["facts"]): ConnectionCandidate => ({ row: row(over), facts });

  it("ingen kandidat = legacy (uregistrert connection går den eldre stien for alltid), også med tomme tilleggsfelt", () => {
    expect(decideConnectionAccess(input([]))).toEqual({ kind: "legacy" });
    expect(decideConnectionAccess(input([], { invalid_rows: 0 }))).toEqual({ kind: "legacy" });
  });

  it("status × handlingsklasse: active/degraded tillatt; pending kun for ren lesing (A); suspended/revoked/retired nektet med egen kode", () => {
    const classes: ConnectionActionClass[] = ["A", "B", "C", "D"];
    const expectations: Record<string, (cls: ConnectionActionClass) => string> = {
      active: () => "allow", degraded: () => "allow", pending: (cls) => (cls === "A" ? "allow" : "connection_pending_write"),
      suspended: () => "connection_suspended", revoked: () => "connection_revoked", retired: () => "connection_retired"
    };
    for (const status of CONNECTION_STATUSES) for (const cls of classes) {
      const r = c({ status });
      const decision = decideConnectionAccess(input([r], { action_class: cls }));
      const want = expectations[status]!(cls);
      if (want === "allow") expect(decision, `${status}/${cls}`).toEqual({ kind: "allow", connection_ids: [r.row.connection_id] });
      else expect(decision, `${status}/${cls}`).toEqual({ kind: "deny", code: want, connection_id: r.row.connection_id });
    }
  });

  it("flere kandidater: en nyere aktiv tilkobling gjenåpner connectoren når den eldre er AVVIKLET (A10), men en stoppet (suspendert/tilbakekalt) rad stopper connectoren selv om en annen er aktiv (deny-wins, F1); ellers den mest alvorlige koden, deretter laveste id", () => {
    const retired = c({ status: "retired", connection_id: "conn_" + "a".repeat(26) });
    const active = c({ status: "active", connection_id: "conn_" + "b".repeat(26) });
    expect(decideConnectionAccess(input([retired, active]))).toEqual({ kind: "allow", connection_ids: [active.row.connection_id] });
    const suspended = c({ status: "suspended", connection_id: "conn_" + "c".repeat(26) });
    const revoked = c({ status: "revoked", connection_id: "conn_" + "d".repeat(26) });
    const decision = decideConnectionAccess(input([suspended, retired, revoked]));
    expect(decision).toEqual({ kind: "deny", code: "connection_revoked", connection_id: revoked.row.connection_id });
    const r1 = c({ status: "suspended", connection_id: "conn_" + "z".repeat(26) });
    const r2 = c({ status: "suspended", connection_id: "conn_" + "y".repeat(26) });
    expect(decideConnectionAccess(input([r1, r2]))).toEqual({ kind: "deny", code: "connection_suspended", connection_id: r2.row.connection_id });
    // F1: tidligere tillot NOEN tilgjengelig rad; nå nekter en suspendert/tilbakekalt rad uansett (koden er den samme som en stoppet rad alene ville gitt)
    expect(decideConnectionAccess(input([active, suspended]))).toEqual({ kind: "deny", code: "connection_suspended", connection_id: suspended.row.connection_id });
    expect(decideConnectionAccess(input([active, revoked]))).toEqual({ kind: "deny", code: "connection_revoked", connection_id: revoked.row.connection_id });
  });

  it("allow-listen er sortert og inneholder kun tilgjengelige rader (en avviklet rad ved siden av stopper ikke)", () => {
    const a = c({ status: "active", connection_id: "conn_" + "q".repeat(26) });
    const b = c({ status: "degraded", connection_id: "conn_" + "b".repeat(26) });
    const s = c({ status: "retired", connection_id: "conn_" + "a".repeat(26) });
    expect(decideConnectionAccess(input([a, s, b]))).toEqual({ kind: "allow", connection_ids: [b.row.connection_id, a.row.connection_id] });
    const stopped = c({ status: "suspended", connection_id: "conn_" + "a".repeat(26) });
    expect(decideConnectionAccess(input([a, stopped, b]))).toEqual({ kind: "deny", code: "connection_suspended", connection_id: stopped.row.connection_id });
  });

  it("rader som ikke lot seg tolke er utilgjengelige (aldri legacy): alene er de deny row_invalid, men en tilgjengelig rad tillater", () => {
    expect(decideConnectionAccess(input([], { invalid_rows: 1 }))).toEqual({ kind: "deny", code: "row_invalid", connection_id: null });
    const ok = c({ status: "active" });
    expect(decideConnectionAccess(input([ok], { invalid_rows: 2 }))).toEqual({ kind: "allow", connection_ids: [ok.row.connection_id] });
    const susp = c({ status: "suspended" });
    expect(decideConnectionAccess(input([susp], { invalid_rows: 1 }))).toEqual({ kind: "deny", code: "connection_suspended", connection_id: susp.row.connection_id });
  });

  it("en rad med UKJENT status er utilgjengelig (row_invalid, aldri tilgjengelig; B10): alene nekter den for alle klasser, og en tilgjengelig rad ved siden av tillater (en ukjent rad stopper ikke alene: PARTIAL, runbook §15)", () => {
    const unknown = c({ status: "paused" as ConnectionStatus, connection_id: "conn_" + "k".repeat(26) });
    for (const cls of ["A", "B", "C", "D"] as const) {
      expect(decideConnectionAccess(input([unknown], { action_class: cls })), cls).toEqual({ kind: "deny", code: "row_invalid", connection_id: unknown.row.connection_id });
    }
    // ukjent er ikke det samme som ventende: en ventende rad tillater ren lesing (A), en ukjent rad tillater aldri
    const pending = c({ status: "pending", connection_id: "conn_" + "k".repeat(26) });
    expect(decideConnectionAccess(input([pending], { action_class: "A" }))).toEqual({ kind: "allow", connection_ids: [pending.row.connection_id] });
    const active = c({ status: "active", connection_id: "conn_" + "a".repeat(26) });
    expect(decideConnectionAccess(input([unknown, active]))).toEqual({ kind: "allow", connection_ids: [active.row.connection_id] });
    // en ukjent rad kommer aldri med i allow-listen (`connection_ids` har kun de tilgjengelige radene, sortert)
    const degraded = c({ status: "degraded", connection_id: "conn_" + "b".repeat(26) });
    expect(decideConnectionAccess(input([degraded, unknown, active]))).toEqual({ kind: "allow", connection_ids: [active.row.connection_id, degraded.row.connection_id] });
  });

  it("en delegert rad styrer KUN kallene til sin egen person (en annen persons kall treffer den ikke: legacy)", () => {
    const delegated = c({ mode: "delegated_user", delegated_person_id: "p-emp", data_class: "PRIVATE", connector_id: "gmail", status: "suspended" }, { member_usable: true, org_lifecycle_state: "active" });
    expect(decideConnectionAccess(input([delegated], { person_id: "p-other" }))).toEqual({ kind: "legacy" });
    expect(decideConnectionAccess(input([delegated], { person_id: "p-emp" }))).toMatchObject({ kind: "deny", code: "connection_suspended" });
  });

  it("delegert: medlemskapet MÅ være brukbart og organisasjonen active (null = ikke org-styrt); manglende fakta er ubrukelig medlem (fail closed)", () => {
    const base = { mode: "delegated_user" as const, delegated_person_id: "p-emp", data_class: "PRIVATE" as const, connector_id: "gmail", status: "active" as const };
    const providers = [pv({ provider: "gmail", status: "passed" })];
    const decide = (facts: ConnectionCandidate["facts"]) => decideConnectionAccess(input([c(base, facts)], { person_id: "p-emp", provider_rows: providers }));
    expect(decide({ member_usable: true, org_lifecycle_state: "active" }).kind).toBe("allow");
    expect(decide({ member_usable: true, org_lifecycle_state: null }).kind).toBe("allow");
    expect(decide({ member_usable: false, org_lifecycle_state: "active" })).toMatchObject({ kind: "deny", code: "member_unusable" });
    expect(decide(undefined)).toMatchObject({ kind: "deny", code: "member_unusable" });
    expect(decide(null)).toMatchObject({ kind: "deny", code: "member_unusable" });
    for (const state of ["suspended", "offboarding", "archived", "delete_pending", "deleted", "unknown_state", ""]) {
      expect(decide({ member_usable: true, org_lifecycle_state: state }), state).toMatchObject({ kind: "deny", code: "org_not_active" });
    }
    // en lesning (A) nektes også: en delegert tilkobling følger medlemskap og livssyklus uansett handlingsklasse
    expect(decideConnectionAccess(input([c(base, { member_usable: false, org_lifecycle_state: "active" })], { person_id: "p-emp", action_class: "A", provider_rows: providers }))).toMatchObject({ kind: "deny", code: "member_unusable" });
  });

  it("provider-verifisering (§13.3) gjelder KUN ai_provider og delegated_user med persondata; ellers uendret (organization_owned og restricted_finance spørres aldri)", () => {
    const blocked: ProviderVerificationRow[] = [pv({ provider: "openai", status: "pending" })];
    const ai = (dc: ConnectionRow["data_class"]) => c({ mode: "ai_provider", connector_id: "openai", data_class: dc, status: "active" });
    expect(decideConnectionAccess(input([ai("PRIVATE")], { provider_rows: blocked }))).toMatchObject({ kind: "deny", code: "provider_verification_blocked" });
    expect(decideConnectionAccess(input([ai("BUSINESS_CONFIDENTIAL")], { provider_rows: blocked }))).toMatchObject({ kind: "deny", code: "provider_verification_blocked" });
    expect(decideConnectionAccess(input([ai("SECRET_RESTRICTED")], { provider_rows: blocked }))).toMatchObject({ kind: "deny", code: "provider_verification_blocked" });
    expect(decideConnectionAccess(input([ai("PUBLIC_OR_LOW_SENSITIVITY")], { provider_rows: blocked })).kind).toBe("allow");
    expect(decideConnectionAccess(input([ai("PRIVATE")], { provider_rows: [pv({ provider: "openai", status: "waived" })] })).kind).toBe("allow");
    expect(decideConnectionAccess(input([ai("PRIVATE")], { provider_rows: [] }))).toMatchObject({ kind: "deny", code: "provider_verification_blocked" });
    const owned = c({ mode: "organization_owned", connector_id: "openai", data_class: "SECRET_RESTRICTED", status: "active" });
    expect(decideConnectionAccess(input([owned], { provider_rows: [] })).kind).toBe("allow");
    const finance = c({ mode: "restricted_finance", connector_id: "stripe", data_class: "SECRET_RESTRICTED", status: "active" });
    expect(decideConnectionAccess(input([finance], { provider_rows: [] })).kind).toBe("allow");
    // funksjonen er riktig per modus: en rad som kun sperrer delegated_person_data sperrer ikke ai_provider
    expect(decideConnectionAccess(input([ai("PRIVATE")], { provider_rows: [pv({ provider: "openai", status: "pending", blocks: ["delegated_person_data"] })] })).kind).toBe("allow");
    const del = c({ mode: "delegated_user", delegated_person_id: "p-emp", connector_id: "openai", data_class: "PRIVATE", status: "active" }, { member_usable: true, org_lifecycle_state: "active" });
    expect(decideConnectionAccess(input([del], { person_id: "p-emp", provider_rows: [pv({ provider: "openai", status: "pending", blocks: ["ai_data_egress"] })] })).kind).toBe("allow");
    expect(decideConnectionAccess(input([del], { person_id: "p-emp", provider_rows: [pv({ provider: "openai", status: "pending", blocks: ["delegated_person_data"] })] }))).toMatchObject({ kind: "deny", code: "provider_verification_blocked" });
  });

  it("klientkoden er ÉN fast streng uansett intern kode (ingen orakel)", () => {
    for (const code of [...CONNECTION_DENIAL_CODES, "ukjent", undefined, null, 42]) expect(clientSafeConnectionReason(code)).toBe("connection_unavailable");
  });
});

describe("deny-wins per connector (fiks-runde 1, F1/D2): sannhetstabell mot et uavhengig orakel", () => {
  const IDS = ["conn_" + "a".repeat(26), "conn_" + "b".repeat(26), "conn_" + "c".repeat(26)];
  const USABLE = (status: ConnectionStatus, cls: ConnectionActionClass): boolean => status === "active" || status === "degraded" || (status === "pending" && cls === "A");

  /** Orakelet er skrevet fra reglene i brief/plan, ikke fra implementasjonen: en stoppet rad (tilbakekalt/suspendert) nekter alltid; uten stoppet rad tillater en tilgjengelig; uten tilgjengelig nektes den mest alvorlige. */
  function oracle(statuses: readonly ConnectionStatus[], cls: ConnectionActionClass): { kind: "legacy" } | { kind: "allow"; ids: string[] } | { kind: "deny"; code: string; id: string } {
    if (statuses.length === 0) return { kind: "legacy" };
    const idOf = (wanted: ConnectionStatus): string => IDS.filter((_, i) => statuses[i] === wanted).sort()[0] as string;
    const has = (wanted: ConnectionStatus): boolean => statuses.includes(wanted);
    const usable = statuses.some((s) => USABLE(s, cls));
    if (usable) {
      if (has("revoked")) return { kind: "deny", code: "connection_revoked", id: idOf("revoked") };
      if (has("suspended")) return { kind: "deny", code: "connection_suspended", id: idOf("suspended") };
      return { kind: "allow", ids: IDS.filter((_, i) => statuses[i] !== undefined && USABLE(statuses[i] as ConnectionStatus, cls)).sort() };
    }
    if (has("revoked")) return { kind: "deny", code: "connection_revoked", id: idOf("revoked") };
    if (has("retired")) return { kind: "deny", code: "connection_retired", id: idOf("retired") };
    if (has("suspended")) return { kind: "deny", code: "connection_suspended", id: idOf("suspended") };
    return { kind: "deny", code: "connection_pending_write", id: idOf("pending") };
  }

  type Variant = { name: string; over: Partial<ConnectionRow>; facts: ConnectionCandidate["facts"]; person: string; providers: ProviderVerificationRow[] };
  const VARIANTS: Variant[] = [
    { name: "organization_owned", over: {}, facts: undefined, person: "p-owner", providers: [] },
    { name: "restricted_finance", over: { mode: "restricted_finance", connector_id: "stripe" }, facts: undefined, person: "p-owner", providers: [] },
    { name: "ai_provider (lav sensitivitet)", over: { mode: "ai_provider", connector_id: "openai", data_class: "PUBLIC_OR_LOW_SENSITIVITY" }, facts: undefined, person: "p-owner", providers: [] },
    { name: "delegated_user (brukbart medlem, godkjent provider)", over: { mode: "delegated_user", delegated_person_id: "p-emp", connector_id: "gmail", data_class: "PRIVATE" }, facts: { member_usable: true, org_lifecycle_state: "active" }, person: "p-emp", providers: [pv({ provider: "gmail", status: "passed" })] }
  ];

  it("ALLE rekkefølger av 1-3 rader (6 statuser) × handlingsklasse A/B × modus gir nøyaktig orakelets svar", () => {
    const statuses = [...CONNECTION_STATUSES];
    const sequences: ConnectionStatus[][] = [];
    for (const a of statuses) {
      sequences.push([a]);
      for (const b of statuses) {
        sequences.push([a, b]);
        for (const c3 of statuses) sequences.push([a, b, c3]);
      }
    }
    expect(sequences.length).toBe(6 + 36 + 216);
    let checked = 0;
    for (const variant of VARIANTS) for (const cls of ["A", "B"] as ConnectionActionClass[]) for (const seqOfStatuses of sequences) {
      const candidates: ConnectionCandidate[] = seqOfStatuses.map((status, i) => ({ row: row({ ...variant.over, status, connection_id: IDS[i] as string }), facts: variant.facts }));
      const got = decideConnectionAccess({ candidates, action_class: cls, person_id: variant.person, provider_rows: variant.providers, now: NOW });
      const want = oracle(seqOfStatuses, cls);
      const label = `${variant.name} ${cls} [${seqOfStatuses.join(",")}]`;
      if (want.kind === "allow") expect(got, label).toEqual({ kind: "allow", connection_ids: want.ids });
      else if (want.kind === "deny") expect(got, label).toEqual({ kind: "deny", code: want.code, connection_id: want.id });
      else expect(got, label).toEqual({ kind: "legacy" });
      checked += 1;
    }
    expect(checked).toBe(VARIANTS.length * 2 * 258);
  });

  it("A3-RESULT/A3-SHARED: en tilbakekalt eller suspendert rad stopper connectoren selv når en annen rad er aktiv (frem og tilbake: avvikling åpner igjen)", () => {
    const active = { row: row({ status: "active", connection_id: IDS[0] as string }), facts: undefined };
    const revoked = { row: row({ status: "revoked", connection_id: IDS[1] as string }), facts: undefined };
    const decide = (cands: ConnectionCandidate[]) => decideConnectionAccess({ candidates: cands, action_class: "B", person_id: "p-owner", provider_rows: [], now: NOW });
    expect(decide([active, revoked])).toEqual({ kind: "deny", code: "connection_revoked", connection_id: IDS[1] });
    expect(decide([revoked, active])).toEqual({ kind: "deny", code: "connection_revoked", connection_id: IDS[1] });
    const retiredNow = { row: row({ status: "retired", connection_id: IDS[1] as string }), facts: undefined };
    expect(decide([active, retiredNow])).toEqual({ kind: "allow", connection_ids: [IDS[0]] });
  });

  it("A3-PENDING: en ventende rad ved siden av en stoppet rad nekter også ren lesing (klasse A); pending alene tillater lesing", () => {
    const pending = { row: row({ status: "pending", connection_id: IDS[0] as string }), facts: undefined };
    const suspended = { row: row({ status: "suspended", connection_id: IDS[1] as string }), facts: undefined };
    const decide = (cands: ConnectionCandidate[], cls: ConnectionActionClass) => decideConnectionAccess({ candidates: cands, action_class: cls, person_id: "p-owner", provider_rows: [], now: NOW });
    expect(decide([pending, suspended], "A")).toEqual({ kind: "deny", code: "connection_suspended", connection_id: IDS[1] });
    expect(decide([pending], "A")).toEqual({ kind: "allow", connection_ids: [IDS[0]] });
  });

  it("sekundære nektelser stopper IKKE alene når en annen rad er tilgjengelig: ikke-brukbart medlem, organisasjon ikke aktiv, provider sperret og ventende skriving (kun revoked/suspended stopper)", () => {
    const org = { row: row({ status: "active", connection_id: IDS[0] as string, connector_id: "gmail" }), facts: undefined };
    const delegated = (facts: ConnectionCandidate["facts"], status: ConnectionStatus = "active"): ConnectionCandidate => ({
      row: row({ mode: "delegated_user", delegated_person_id: "p-emp", connector_id: "gmail", data_class: "PRIVATE", status, connection_id: IDS[1] as string }), facts
    });
    const decide = (cands: ConnectionCandidate[], providers: ProviderVerificationRow[] = [pv({ provider: "gmail", status: "passed" })]) => decideConnectionAccess({ candidates: cands, action_class: "B", person_id: "p-emp", provider_rows: providers, now: NOW });
    expect(decide([org, delegated({ member_usable: false, org_lifecycle_state: "active" })])).toEqual({ kind: "allow", connection_ids: [IDS[0]] });
    expect(decide([org, delegated({ member_usable: true, org_lifecycle_state: "suspended" })])).toEqual({ kind: "allow", connection_ids: [IDS[0]] });
    expect(decide([org, delegated({ member_usable: true, org_lifecycle_state: "active" })], [pv({ provider: "gmail", status: "pending" })])).toEqual({ kind: "allow", connection_ids: [IDS[0]] });
    expect(decide([org, delegated({ member_usable: true, org_lifecycle_state: "active" }, "pending")])).toEqual({ kind: "allow", connection_ids: [IDS[0]] });
    // men en SUSPENDERT delegert rad stopper personens kall, mens en annen persons kall ikke berøres
    const stopped = delegated({ member_usable: true, org_lifecycle_state: "active" }, "suspended");
    expect(decide([org, stopped])).toEqual({ kind: "deny", code: "connection_suspended", connection_id: IDS[1] });
    expect(decideConnectionAccess({ candidates: [org, stopped], action_class: "B", person_id: "p-other", provider_rows: [], now: NOW })).toEqual({ kind: "allow", connection_ids: [IDS[0]] });
    // en tilbakekalt organisasjonsrad stopper også en delegert persons kall
    const revokedOrg = { row: row({ status: "revoked", connection_id: IDS[2] as string, connector_id: "gmail" }), facts: undefined };
    expect(decide([delegated({ member_usable: true, org_lifecycle_state: "active" }), revokedOrg])).toEqual({ kind: "deny", code: "connection_revoked", connection_id: IDS[2] });
  });

  it("D2 (delt ref / ukjent verktøy): kandidater for FLERE connectorer vurderes hver for seg og kallet nektes når NOEN nektes; en connector uten rader (uregistrert) er legacy og nekter aldri", () => {
    const cal = (status: ConnectionStatus, id: string): ConnectionCandidate => ({ row: row({ connector_id: "google_calendar", status, connection_id: id }), facts: undefined });
    const drive = (status: ConnectionStatus, id: string): ConnectionCandidate => ({ row: row({ connector_id: "google_drive", status, connection_id: id }), facts: undefined });
    const decide = (cands: ConnectionCandidate[], extra: Partial<Parameters<typeof decideConnectionAccess>[0]> = {}) => decideConnectionAccess({ candidates: cands, action_class: "B", person_id: "p-owner", provider_rows: [], now: NOW, ...extra });
    // begge tilgjengelige: tillat (begge id-er, sortert)
    expect(decide([drive("active", IDS[1] as string), cal("active", IDS[0] as string)])).toEqual({ kind: "allow", connection_ids: [IDS[0], IDS[1]] });
    // den ene stoppet, den andre aktiv: nekt (D2: aldri «den aktive vinner»)
    expect(decide([cal("active", IDS[0] as string), drive("revoked", IDS[1] as string)])).toEqual({ kind: "deny", code: "connection_revoked", connection_id: IDS[1] });
    expect(decide([cal("suspended", IDS[0] as string), drive("active", IDS[1] as string)])).toEqual({ kind: "deny", code: "connection_suspended", connection_id: IDS[0] });
    // uregistrert drive (ingen rader) + aktiv kalender: tillat kun kalenderraden; uregistrert drive + stoppet kalender: nekt
    expect(decide([cal("active", IDS[0] as string)])).toEqual({ kind: "allow", connection_ids: [IDS[0]] });
    expect(decide([cal("revoked", IDS[0] as string)])).toEqual({ kind: "deny", code: "connection_revoked", connection_id: IDS[0] });
    // en AVVIKLET connector uten tilgjengelig rad nekter (registrert og ikke i bruk), også med en aktiv annen connector
    expect(decide([cal("retired", IDS[0] as string), drive("active", IDS[1] as string)])).toEqual({ kind: "deny", code: "connection_retired", connection_id: IDS[0] });
    // en nyere aktiv rad for kalenderen åpner kalenderen igjen (A10) selv om en eldre er avviklet, og drive er aktiv: tillat
    expect(decide([cal("retired", IDS[0] as string), cal("active", IDS[2] as string), drive("active", IDS[1] as string)])).toEqual({ kind: "allow", connection_ids: [IDS[1], IDS[2]] });
    // ventende: lesing (A) tillatt for begge, skriving (B) nektet for den ventende connectoren
    expect(decide([cal("pending", IDS[0] as string), drive("active", IDS[1] as string)], { action_class: "A" })).toEqual({ kind: "allow", connection_ids: [IDS[0], IDS[1]] });
    expect(decide([cal("pending", IDS[0] as string), drive("active", IDS[1] as string)])).toEqual({ kind: "deny", code: "connection_pending_write", connection_id: IDS[0] });
    // ugyldige rader: utilgjengelige men stopper ikke alene (PARTIAL: en ulesbar rad kan ikke kjennes som tilbakekalt)
    expect(decide([cal("active", IDS[0] as string), drive("active", IDS[1] as string)], { invalid_rows: 1 })).toEqual({ kind: "allow", connection_ids: [IDS[0], IDS[1]] });
    expect(decide([cal("active", IDS[0] as string), drive("revoked", IDS[1] as string)], { invalid_rows: 1 })).toEqual({ kind: "deny", code: "connection_revoked", connection_id: IDS[1] });
    expect(decide([], { invalid_rows: 1 })).toEqual({ kind: "deny", code: "row_invalid", connection_id: null });
  });

  it("de stoppende kodene er nøyaktig revoked og suspended (listen er frosset)", () => {
    expect([...CONNECTION_STOPPING_DENIAL_CODES]).toEqual(["connection_revoked", "connection_suspended"]);
    expect(Object.isFrozen(CONNECTION_STOPPING_DENIAL_CODES)).toBe(true);
  });
});

describe("overlappsadvarsler (fiks-runde 1, F1): register/link av en rad ved siden av en annen for samme connector", () => {
  const IDS = ["conn_" + "a".repeat(26), "conn_" + "b".repeat(26), "conn_" + "c".repeat(26), "conn_" + "d".repeat(26)];
  const subject = row({ connection_id: IDS[0] as string, status: "pending" });
  const other = (over: Partial<ConnectionRow>): ConnectionRow => row({ connector_id: subject.connector_id, ...over });

  it("ingen andre rader (eller kun subjekt og avviklede rader) gir ingen advarsel", () => {
    expect(connectionOverlapWarnings(subject, [])).toEqual([]);
    expect(connectionOverlapWarnings(subject, [subject])).toEqual([]);
    expect(connectionOverlapWarnings(subject, [other({ status: "retired", connection_id: IDS[1] as string })])).toEqual([]);
  });

  it("en annen levende rad (pending/active/degraded/suspended) med samme modus = second_live_connection (id-ene sortert); en stoppet rad gir i tillegg connector_stopped_by_other_row", () => {
    const warns = connectionOverlapWarnings(subject, [other({ status: "active", connection_id: IDS[2] as string }), other({ status: "degraded", connection_id: IDS[1] as string }), other({ status: "suspended", connection_id: IDS[3] as string })]);
    expect(warns).toEqual([
      { code: "second_live_connection", connection_ids: [IDS[1], IDS[2], IDS[3]] },
      { code: "connector_stopped_by_other_row", connection_ids: [IDS[3]] }
    ]);
    expect(connectionOverlapWarnings(subject, [other({ status: "revoked", connection_id: IDS[1] as string })])).toEqual([{ code: "connector_stopped_by_other_row", connection_ids: [IDS[1]] }]);
  });

  it("rader i et ANNET miljø, en annen tenant eller en annen connector teller ikke; en annen modus gir kun stoppvarselet (ikke second_live)", () => {
    expect(connectionOverlapWarnings(subject, [other({ environment: "dev", status: "active", connection_id: IDS[1] as string })])).toEqual([]);
    expect(connectionOverlapWarnings(subject, [other({ tenant_id: "tenant-b", status: "active", connection_id: IDS[1] as string })])).toEqual([]);
    expect(connectionOverlapWarnings(subject, [other({ connector_id: "google_drive", status: "revoked", connection_id: IDS[1] as string })])).toEqual([]);
    expect(connectionOverlapWarnings(subject, [other({ mode: "restricted_finance", status: "active", connection_id: IDS[1] as string })])).toEqual([]);
    expect(connectionOverlapWarnings(subject, [other({ mode: "restricted_finance", status: "revoked", connection_id: IDS[1] as string })])).toEqual([{ code: "connector_stopped_by_other_row", connection_ids: [IDS[1]] }]);
  });

  it("delegert: kun SAMME persons delegerte rader og organisasjonens rader er anvendbare; en annen persons delegerte rad teller ikke, og en delegert rad teller ikke for en organisasjonsrad", () => {
    const mine = row({ connection_id: IDS[0] as string, mode: "delegated_user", delegated_person_id: "p-emp", connector_id: "gmail", data_class: "PRIVATE", status: "pending" });
    const sameConnector = (over: Partial<ConnectionRow>): ConnectionRow => row({ connector_id: "gmail", ...over });
    expect(connectionOverlapWarnings(mine, [sameConnector({ mode: "delegated_user", delegated_person_id: "p-other", data_class: "PRIVATE", status: "revoked", connection_id: IDS[1] as string })])).toEqual([]);
    expect(connectionOverlapWarnings(mine, [sameConnector({ mode: "delegated_user", delegated_person_id: "p-emp", data_class: "PRIVATE", status: "active", connection_id: IDS[1] as string })])).toEqual([{ code: "second_live_connection", connection_ids: [IDS[1]] }]);
    expect(connectionOverlapWarnings(mine, [sameConnector({ status: "revoked", connection_id: IDS[1] as string })])).toEqual([{ code: "connector_stopped_by_other_row", connection_ids: [IDS[1]] }]);
    const org = row({ connection_id: IDS[0] as string, connector_id: "gmail", status: "pending" });
    expect(connectionOverlapWarnings(org, [sameConnector({ mode: "delegated_user", delegated_person_id: "p-emp", data_class: "PRIVATE", status: "revoked", connection_id: IDS[1] as string })])).toEqual([]);
  });
});

describe("sveipplanen (K3 tick, A5): kun stramming, aldri løsning", () => {
  const plan = (r: Partial<ConnectionRow>, extra: Partial<Parameters<typeof planConnectionSweep>[0]> = {}) => planConnectionSweep({ row: row(r), secret_ref_status: null, rotation_status: null, now: NOW, ...extra });
  const delegated = { mode: "delegated_user" as const, delegated_person_id: "p-emp", data_class: "PRIVATE" as const, connector_id: "gmail" };

  it("revoked/retired: ingenting", () => {
    expect(plan({ status: "revoked" })).toEqual([]);
    expect(plan({ status: "retired" })).toEqual([]);
  });

  it("delegert: organisasjonens livssyklus først (suspended -> suspender, offboarding -> tilbakekall, resten -> tilbakekall), alene uten måling", () => {
    const d = (state: string | null, usable = true) => ({ delegated: { member_usable: usable, org_lifecycle_state: state } });
    expect(plan(delegated, d("suspended"))).toEqual([{ op: "suspend", reason: "org_suspended" }]);
    expect(plan({ ...delegated, status: "suspended" }, d("suspended"))).toEqual([]);
    expect(plan(delegated, d("offboarding"))).toEqual([{ op: "revoke", reason: "org_offboarding" }]);
    expect(plan({ ...delegated, status: "suspended" }, d("offboarding"))).toEqual([{ op: "revoke", reason: "org_offboarding" }]);
    for (const state of ["archived", "delete_pending", "deleted", "weird"]) expect(plan(delegated, d(state)), state).toEqual([{ op: "revoke", reason: "org_not_active" }]);
    expect(plan(delegated, d("suspended", false))).toEqual([{ op: "suspend", reason: "org_suspended" }]);
  });

  it("delegert: medlem som ikke er brukbart suspenderer (tilbakekalt medlemskap tilbakekaller); manglende fakta er ubrukelig medlem; et brukbart medlem gir måling som vanlig", () => {
    const d = (status: string | null, usable: boolean) => ({ delegated: { member_usable: usable, org_lifecycle_state: "active", member_status: status } });
    expect(plan(delegated, d("suspended", false))).toEqual([{ op: "suspend", reason: "member_unusable" }]);
    expect(plan(delegated, d("invited", false))).toEqual([{ op: "suspend", reason: "member_unusable" }]);
    expect(plan(delegated, d(null, false))).toEqual([{ op: "suspend", reason: "member_unusable" }]);
    expect(plan(delegated, d("revoked", false))).toEqual([{ op: "revoke", reason: "member_unusable" }]);
    expect(plan({ ...delegated, status: "suspended" }, d("suspended", false))).toEqual([]);
    expect(plan({ ...delegated, status: "suspended" }, d("revoked", false))).toEqual([{ op: "revoke", reason: "member_unusable" }]);
    expect(plan(delegated, {})).toEqual([{ op: "suspend", reason: "member_unusable" }]);
    expect(plan(delegated, d("active", true))).toEqual([]);
  });

  it("en suspendert tilkobling måles ikke (gjenopptakelse er manuell), og org-livssyklus gjelder kun delegerte (organization_owned røres ikke av en suspendert org)", () => {
    expect(plan({ status: "suspended", verification_status: "verified", verification_expires_at: "2020-01-01T00:00:00.000Z" })).toEqual([]);
    expect(plan({ mode: "organization_owned" }, { delegated: { member_usable: false, org_lifecycle_state: "offboarding" } })).toEqual([]);
  });

  it("verifisering utløpt -> expire_verification, og en aktiv tilkobling speiles som degraded (måling); en frist i fremtiden og en verifisert uten frist gjør ingenting", () => {
    expect(plan({ verification_expires_at: "2026-12-10T11:00:00.000Z" })).toEqual([{ op: "expire_verification" }, { op: "degrade", reason: "verification_expired" }]);
    expect(plan({ verification_expires_at: "2026-12-10T13:00:00.000Z" })).toEqual([]);
    expect(plan({ verification_expires_at: null })).toEqual([]);
    expect(plan({ status: "pending", verification_expires_at: "2026-12-10T11:00:00.000Z" })).toEqual([{ op: "expire_verification" }]);
    expect(plan({ verification_status: "expired", verification_expires_at: "2026-12-10T11:00:00.000Z" })).toEqual([{ op: "degrade", reason: "verification_expired" }]);
    expect(plan({ verification_status: "failed", verified_at: null })).toEqual([{ op: "degrade", reason: "verification_failed" }]);
    expect(plan({ verification_status: "unverified", verified_at: null })).toEqual([]);
  });

  it("rotasjon/secret_ref speiles som degraded KUN som måling: tilbakekalt ref, rotasjon påkrevd, forfalt kalender; ok og special gir ingenting; en degradert går tilbake når grunnen er borte", () => {
    expect(plan({}, { secret_ref_status: "revoked" })).toEqual([{ op: "degrade", reason: "secret_ref_revoked" }]);
    expect(plan({}, { secret_ref_status: "rotation_required" })).toEqual([{ op: "degrade", reason: "rotation_required" }]);
    expect(plan({}, { secret_ref_status: "rotating" })).toEqual([{ op: "degrade", reason: "rotation_required" }]);
    expect(plan({}, { secret_ref_status: "active", rotation_status: "overdue" })).toEqual([{ op: "degrade", reason: "rotation_overdue" }]);
    expect(plan({}, { secret_ref_status: "active", rotation_status: "stale" })).toEqual([{ op: "degrade", reason: "rotation_overdue" }]);
    for (const rotation of ["ok", "due_soon", "special", null]) expect(plan({}, { secret_ref_status: "active", rotation_status: rotation }), String(rotation)).toEqual([]);
    expect(plan({ status: "degraded" }, { secret_ref_status: "active", rotation_status: "ok" })).toEqual([{ op: "recover" }]);
    expect(plan({ status: "degraded" }, { secret_ref_status: "revoked" })).toEqual([]);
    expect(plan({ status: "degraded", verification_status: "failed", verified_at: null }, { secret_ref_status: "active", rotation_status: "ok" })).toEqual([]);
    expect(plan({ status: "pending" }, { secret_ref_status: "revoked" })).toEqual([]);
  });

  it("degrade-årsak fra secret_ref er en ren avbildning (tabell)", () => {
    const cases: Array<[string | null, string | null, string | null]> = [
      ["revoked", null, "secret_ref_revoked"], ["retired", null, "secret_ref_revoked"], ["rotation_required", "ok", "rotation_required"], ["rotating", null, "rotation_required"], ["active", "overdue", "rotation_overdue"],
      ["active", "stale", "rotation_overdue"], ["active", "ok", null], ["active", "due_soon", null], ["active", "special", null], [null, null, null], ["weird", null, null]
    ];
    for (const [status, rotation, want] of cases) expect(connectionDegradeReasonFromSecretRef({ secret_ref_status: status, rotation_status: rotation }), `${status}/${rotation}`).toBe(want);
  });

  it("verifiseringsutløp: kun verified med passert (eller uleselig) frist; ugyldig now gir RangeError", () => {
    const e = (verification_status: ConnectionRow["verification_status"], at: string | null) => connectionVerificationExpired({ verification_status, verification_expires_at: at }, NOW);
    expect(e("verified", "2026-12-10T12:00:00.000Z")).toBe(true);
    expect(e("verified", "2026-12-10T12:00:00.001Z")).toBe(false);
    expect(e("verified", null)).toBe(false);
    expect(e("verified", "bogus")).toBe(true);
    expect(e("expired", "2020-01-01T00:00:00.000Z")).toBe(false);
    expect(e("failed", "2020-01-01T00:00:00.000Z")).toBe(false);
    expect(() => connectionVerificationExpired({ verification_status: "verified", verification_expires_at: null }, new Date("x"))).toThrow(RangeError);
  });
});

describe("signal, revisjon og navnevakter", () => {
  it("signalskjemaet er strengt: ukjente felt og verdier avvises, og koden er et lukket tegnsett", () => {
    const ok = { kind: "revoked", tenant_id: T, at_ms: 1, code: "owner_decision", connection_id: `conn_${code26(1)}`, connector_id: "stripe", environment: "prod", mode: "restricted_finance" };
    expect(ConnectionSignalSchema.safeParse(ok).success).toBe(true);
    for (const bad of [{ ...ok, extra: 1 }, { ...ok, kind: "boom" }, { ...ok, code: "Has Space" }, { ...ok, connection_id: "x" }, { ...ok, environment: "production" }, { ...ok, at_ms: -1 }, { ...ok, token: "abc" }]) {
      expect(ConnectionSignalSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("F4: suppressed_count er et valgfritt, positivt heltall (aldri 0, negativt, brøk, tekst eller utenfor sikkert heltall); skjemaet er fortsatt strengt", () => {
    const base = { kind: "denied", tenant_id: T, at_ms: 1, code: "connection_revoked", connection_id: `conn_${code26(1)}`, environment: "prod" };
    for (const good of [1, 2, 149, Number.MAX_SAFE_INTEGER]) {
      const parsed = ConnectionSignalSchema.safeParse({ ...base, suppressed_count: good });
      expect(parsed.success, String(good)).toBe(true);
      if (parsed.success) expect(parsed.data.suppressed_count).toBe(good);
    }
    expect(ConnectionSignalSchema.safeParse(base).success).toBe(true);
    for (const bad of [0, -1, 1.5, "3", null, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(ConnectionSignalSchema.safeParse({ ...base, suppressed_count: bad }).success, String(bad)).toBe(false);
    }
    expect(ConnectionSignalSchema.safeParse({ ...base, suppressed_count: 3, extra: 1 }).success).toBe(false);
  });

  it("revisjonskodene er unike, og kodene bruker ikke det reserverte `_v2_` eller de forbudte stammene (skill/capabilit)", () => {
    expect(new Set(CONNECTION_AUDIT_TYPES).size).toBe(CONNECTION_AUDIT_TYPES.length);
    for (const t of CONNECTION_AUDIT_TYPES) expect(t).toMatch(/^(connection|provider_verification)\.[a-z_]+$/);
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "connections.ts"), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/skill/i);
    expect(code).not.toMatch(/capabilit/i);
    expect(code).not.toMatch(/_v2_/);
    expect(source).not.toMatch(/process\.env\b.*=/);
    expect(connectionsMode({ JARVIS_MC_CONNECTIONS: "observe" })).toBe("observe");
  });
});

describe("pinnede tabeller og grensetilfeller (lukker hull funnet av mutantrunden)", () => {
  it("årsakstabellene er pinnet ORDRETT (en tilføyd eller fjernet årsak feller testen: kontrakten, databasens par og runbooken følger samme liste)", () => {
    expect(CONNECTION_EVENT_REASONS).toEqual({
      registered: ["registered"],
      activated: ["verified", "owner_decision"],
      recovered: ["recovered"],
      degraded: ["rotation_required", "rotation_overdue", "secret_ref_revoked", "verification_failed", "verification_expired"],
      suspended: ["owner_decision", "incident_suspected", "permission_change", "tenant_change", "org_suspended", "member_unusable"],
      resumed: ["owner_decision", "recovered"],
      revoked: ["owner_decision", "leak", "incident_suspected", "permission_change", "offboarding", "owner_change", "tenant_change", "org_offboarding", "org_not_active", "member_unusable"],
      retired: ["owner_decision", "superseded", "no_longer_needed"],
      linked: ["secret_ref_linked", "secret_ref_replaced"],
      verified: ["verified"],
      verification_failed: ["verification_failed"],
      verification_expired: ["verification_expired"]
    });
    expect(PROVIDER_VERIFICATION_EVENT_REASONS).toEqual({
      seeded: ["seeded"],
      started: ["started", "evidence_registered", "owner_decision"],
      passed: ["evidence_registered", "owner_decision"],
      failed: ["verification_failed"],
      expired: ["expired"],
      waived: ["waived_by_owner"],
      rerun: ["provider_changed", "region_changed", "data_class_changed", "terms_changed", "owner_decision"]
    });
    // en tilbakekalling kan aldri bære en suspenderings- eller verifiseringsårsak, og en avvikling aldri `leak`
    expect(connectionReasonAllowed("suspended", "leak")).toBe(false);
    expect(connectionReasonAllowed("retired", "leak")).toBe(false);
    expect(connectionReasonAllowed("activated", "recovered")).toBe(false);
    expect(providerVerificationReasonAllowed("failed", "owner_decision")).toBe(false);
    expect(providerVerificationReasonAllowed("rerun", "owner_decision")).toBe(true);
  });

  it("etikettformen: kort slug som starter med bokstav (aldri siffer, store bokstaver, @ eller mellomrom), 2-40 tegn, og et telefonnummer (7 siffer på rad) avvises mens 6 siffer passerer", () => {
    for (const ok of ["main", "a1", "support_inbox", "a-b", `a${"b".repeat(39)}`, "acct-123456"]) expect(CONNECTION_ACCOUNT_LABEL_RE.test(ok), ok).toBe(true);
    for (const bad of ["1abc", "-ab", "_ab", "Main", "a@b.invalid", "a b", "a", `a${"b".repeat(40)}`, "", "æøå"]) expect(CONNECTION_ACCOUNT_LABEL_RE.test(bad), bad).toBe(false);
    const input = (label: string) => ({ tenant_id: T, environment: "prod", mode: "organization_owned", connector_id: "slack", account_label: label, data_class: "BUSINESS_CONFIDENTIAL" });
    expect(validateConnectionRegistration(input("acct-123456")).ok).toBe(true);
    expect(validateConnectionRegistration(input("acct-1234567"))).toEqual({ ok: false, problems: ["account_label_invalid"] });
    expect(validateConnectionRegistration(input("acct-12-34567")).ok).toBe(true);
    expect(validateConnectionRegistration(input("1abc")).ok).toBe(false);
  });

  it("avslagskodenes alvorlighet er den dokumenterte (revoked > retired > suspended > org_not_active > member_unusable > provider > pending > ugyldig rad), også når radene har ulike fakta (ren funksjon)", () => {
    const ctx = { person_id: "p-emp", provider_rows: [], now: NOW };
    const code = (candidates: ConnectionCandidate[], invalid = 0, action_class: ConnectionActionClass = "B") => {
      const d = decideConnectionAccess({ ...ctx, candidates, invalid_rows: invalid, action_class });
      return d.kind === "deny" ? d.code : d.kind;
    };
    const d = { mode: "delegated_user" as const, delegated_person_id: "p-emp", data_class: "PRIVATE" as const, connector_id: "gmail" };
    const memberUnusable: ConnectionCandidate = { row: row({ ...d, connection_id: `conn_${"a".repeat(25)}b` }), facts: { member_usable: false, org_lifecycle_state: "active" } };
    const orgStopped: ConnectionCandidate = { row: row({ ...d, connection_id: `conn_${"a".repeat(25)}c` }), facts: { member_usable: true, org_lifecycle_state: "suspended" } };
    expect(code([memberUnusable, orgStopped])).toBe("org_not_active");
    expect(code([orgStopped, memberUnusable])).toBe("org_not_active");
    const revoked = { row: row({ status: "revoked" }), facts: null };
    const retired = { row: row({ status: "retired" }), facts: null };
    const suspended = { row: row({ status: "suspended" }), facts: null };
    const pendingWrite = { row: row({ status: "pending" }), facts: null };
    expect(code([retired, revoked])).toBe("connection_revoked");
    expect(code([suspended, retired])).toBe("connection_retired");
    expect(code([orgStopped, suspended])).toBe("connection_suspended");
    expect(code([pendingWrite, memberUnusable])).toBe("member_unusable");
    expect(code([pendingWrite], 1)).toBe("connection_pending_write");
    expect(code([], 1)).toBe("row_invalid");
    const blocked = row({ mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE", status: "active", secret_ref_id: null });
    expect(code([{ row: blocked, facts: null }, orgStopped])).toBe("org_not_active");
    expect(code([{ row: blocked, facts: null }, pendingWrite])).toBe("provider_verification_blocked");
  });

  it("sveipplanen rører aldri en tilbakekalt eller avviklet rad, selv med utløpt verifisering og forfalt rotasjon (kun levende rader planlegges)", () => {
    const expired = { verification_status: "verified" as const, verification_expires_at: "2026-12-09T00:00:00.000Z" };
    for (const status of ["revoked", "retired"] as ConnectionStatus[]) {
      expect(planConnectionSweep({ row: row({ status, ...expired }), secret_ref_status: "revoked", rotation_status: "overdue", now: NOW })).toEqual([]);
    }
    // kontroll: den samme raden som levende planlegger faktisk noe
    expect(planConnectionSweep({ row: row({ status: "active", ...expired }), secret_ref_status: null, rotation_status: null, now: NOW })).toEqual([{ op: "expire_verification" }, { op: "degrade", reason: "verification_expired" }]);
  });

  it("katalogregelen: en ukjent ref faller tilbake på connectorene som påstår verktøyet, og en ukjent ref uten påstand treffer ingen", () => {
    const catalog = buildConnectorCatalog([
      { id: "home_assistant", category: "home", credential_refs: ["JARVIS_HA_TOKEN"], tool_ids: ["home-assistant", "home_assistant"] },
      { id: "cloudflare", category: "infra", credential_refs: ["JARVIS_CF_TOKEN"], tool_ids: ["cloudflare"] }
    ]);
    expect(connectorIdsForCall(catalog, { tool_id: "home-assistant", credential_ref: "JARVIS_UNKNOWN" })).toEqual(["home_assistant"]);
    expect(connectorIdsForCall(catalog, { tool_id: "nothing", credential_ref: "JARVIS_UNKNOWN" })).toEqual([]);
    expect(connectorIdsForCall(catalog, { tool_id: "cloudflare", credential_ref: "JARVIS_CF_TOKEN" })).toEqual(["cloudflare"]);
  });
});
