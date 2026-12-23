import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { DEBT_EVENT_KINDS, computeConnectorDebt } from "@jarvis/connector-sdk";
import { ControlCenterRegistry, type ControlCenterReport, type ControlSection } from "@jarvis/executive";
import { CONNECTOR_REGISTRY } from "@jarvis/tool-gateway";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { NEVER_IN_RUNTIME, SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import {
  AUTH_FAILURE_GROUP_LIMIT, CONNECTOR_API_FACTS, CONNECTOR_DEBT_SECTION_FLAG, CONNECTOR_HEALTH_SWEEP_JOB, CONNECTOR_SYNC_JOBS, DEBT_AUTH_WINDOW_DAYS, DEBT_SYNC_EXPECTED_INTERVAL_HOURS, MAINTENANCE_WINDOW_DAYS,
  buildDebtSection, connectorAliasNames, connectorDebtInput, createIntegrationCenter, debtLedgerByConnector, readMaintenance, readToolAudit,
  type AuditToolRow, type ConnectorApiFact, type ConnectorDebtMeasures, type ConnectorView, type HealthEvidence, type JobState, type MaintenanceRow
} from "../src/control-center/integration.ts";
import { CONTROL_CENTER_FLAGS, CONTROL_FEATURE_FLAGS, registerControlCenters } from "../src/control-center/register.ts";
import { productionToolDefinitions } from "./support/production-tools.ts";
import { ScriptedPool, type ScriptedRule } from "./support/scripted-pool.ts";

/**
 * WP-I2a: connector-gjeld i Integrasjonssenteret (runbook docs/runbooks/WPI2_CONNECTOR_SDK_COMPLETION.md §6). Denne filen er den databasefrie delen:
 *  - A: den rene avbildningen (`connectorAliasNames`, `debtLedgerByConnector`, `connectorDebtInput`, `buildDebtSection`) - hver regel er låst av en test (en faktor uten måling er ukjent, aldri 0);
 *  - B: hele senteret mot en skriptet pool: AV = nøyaktig WP-H0 (seks seksjoner, ingen ekstra spørring), PÅ = syv seksjoner der `debt` er SIST og de seks første er UENDRET, alle nye spørringer tenant-skopet;
 *  - C: flagget (eksakt `on`), og at det når containeren (manifest, compose, `.env.example`) og leses kun der det skal.
 * SQL mot ekte Postgres som app-rolle (RLS, org A/B, vindu, CHECK-regelen) og den ekte gateway-flyten er `wpi2a-connector-debt-section-db.test.ts`.
 */
const NOW = new Date("2026-10-09T12:00:00.000Z");
const NOW_ISO = NOW.toISOString();
const H = 3_600_000;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const identity: IdentityContext = { person_id: "person-dc-owner", tenant_id: "tenant-dc", memory_space_id: "personal", session_id: "s", device_id: "dev", channel: "web", auth_strength: "signed" };

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A. Den rene avbildningen
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
const auditRow = (key: string, over: Partial<AuditToolRow> = {}): AuditToolRow => {
  const [tool_id, action] = key.split(".") as [string, string];
  return { tool_id, action, last_ok_at: null, last_fail_at: null, ok_24h: 0, fail_24h: 0, fail_category: null, ...over };
};
const healthOf = (state: HealthEvidence["state"]): HealthEvidence => ({ state, at: NOW_ISO, source: "audit" });
const job = (lag: number | null): JobState => ({ status: "OK", detail_no: "x", last_completed_at: null, lag_hours: lag });
const measures = (over: Partial<ConnectorDebtMeasures> = {}): ConnectorDebtMeasures => ({ connector_id: "github", built: true, isModelProvider: false, ledger: [], auditRows: [], health: null, jobs: [], apiFact: undefined, ...over });
const view = (id: string, tools: string[]): ConnectorView => ({ def: { id }, tool_ids: tools } as unknown as ConnectorView);

describe("connectorAliasNames: samme navnekobling som vedlikeholdsseksjonen alltid har hatt", () => {
  it("registerets id og verktøyets tool_id peker på connectoren (e-post-verktøyet er Gmail), uavhengig av store/små bokstaver ved oppslag", () => {
    const names = connectorAliasNames([view("gmail", ["email"]), view("github", ["github"])]);
    expect(names.get("email")).toBe("gmail");
    expect(names.get("gmail")).toBe("gmail");
    expect(names.get("github")).toBe("github");
    expect(names.get("EMAIL".toLowerCase())).toBe("gmail");
    expect(names.get("ukjent")).toBeUndefined();
  });

  it("en connectors EGEN id vinner alltid over et alias en annen gjør krav på (uansett rekkefølge); et alias gis til den første som krever det", () => {
    const idWins = connectorAliasNames([view("alpha", ["beta"]), view("beta", [])]);
    expect(idWins.get("beta")).toBe("beta");
    const firstClaim = connectorAliasNames([view("a", ["x"]), view("b", ["x"])]);
    expect(firstClaim.get("x")).toBe("a");
  });

  it("det ekte registeret: hver oppføring finnes under sin egen id (små bokstaver), og alle alias peker på en registeroppføring", () => {
    const views = CONNECTOR_REGISTRY.map((def) => ({ def, tool_ids: [] as string[] }) as unknown as ConnectorView);
    const names = connectorAliasNames(views);
    for (const c of CONNECTOR_REGISTRY) expect(names.get(c.id.toLowerCase()), c.id).toBe(c.id);
  });
});

describe("debtLedgerByConnector: journalen per hendelsestype knyttet til registrerte connectorer", () => {
  const names = connectorAliasNames([view("gmail", ["email"]), view("github", ["github"])]);
  const row = (connector_id: string, events: number, minutes: number, kinds?: MaintenanceRow["kinds"]): MaintenanceRow => ({
    connector_id, events, minutes, last_at: ago(H), last_kind: "incident", last_by: "x", ...(kinds !== undefined ? { kinds } : {})
  });

  it("to navn på samme connector (email og gmail) slås sammen per hendelsestype", () => {
    const m = debtLedgerByConnector([
      row("email", 2, 30, [{ event_kind: "credential_rotation", events: 1, minutes: 20 }, { event_kind: "manual_fix", events: 1, minutes: 10 }]),
      row("gmail", 1, 40, [{ event_kind: "manual_fix", events: 1, minutes: 40 }])
    ], names);
    expect(m.byId.get("gmail")).toEqual([{ event_kind: "credential_rotation", events: 1, minutes: 20 }, { event_kind: "manual_fix", events: 2, minutes: 50 }]);
    expect(m.unmeasured.size).toBe(0);
    expect(m.unmatched).toEqual({ events: 0, minutes: 0 });
  });

  it("navn som ikke finnes i registeret telles kun (hendelser og minutter fra radens totaler) og blir aldri en connector", () => {
    const m = debtLedgerByConnector([row("legacy", 4, 40, [{ event_kind: "manual_fix", events: 4, minutes: 40 }]), row("GITHUB", 1, 5, [{ event_kind: "outage", events: 1, minutes: 5 }])], names);
    expect(m.unmatched).toEqual({ events: 4, minutes: 40 });
    expect([...m.byId.keys()]).toEqual(["github"]);
  });

  it("en rad uten fordeling på hendelsestype er UKJENT for connectoren (aldri en tom liste = målt null)", () => {
    const m = debtLedgerByConnector([row("github", 3, 90)], names);
    expect(m.unmeasured.has("github")).toBe(true);
    expect(m.byId.has("github")).toBe(false);
  });

  it("en hendelsestype utenfor `DEBT_EVENT_KINDS` regnes som `other` (aldri forkastet); en connector uten rader mangler i kartet (lest, ingen hendelser)", () => {
    const m = debtLedgerByConnector([row("github", 2, 20, [{ event_kind: "noe_nytt", events: 1, minutes: 5 }, { event_kind: "other", events: 1, minutes: 15 }])], names);
    expect(m.byId.get("github")).toEqual([{ event_kind: "other", events: 2, minutes: 20 }]);
    expect(m.byId.has("gmail")).toBe(false);
    expect(DEBT_EVENT_KINDS).toContain("other");
  });
});

describe("connectorDebtInput: hver avbildningsregel", () => {
  it("vinduene er de senteret FAKTISK måler over: journal 30 døgn, auth-feil 7 døgn, synk forventet daglig", () => {
    const input = connectorDebtInput(measures());
    expect(input).toMatchObject({ connector_id: "github", built: true, window_days: 30, auth_window_days: 7 });
    expect([MAINTENANCE_WINDOW_DAYS, DEBT_AUTH_WINDOW_DAYS, DEBT_SYNC_EXPECTED_INTERVAL_HOURS]).toEqual([30, 7, 24]);
  });

  it("formen er LUKKET: ingen `maintenance_owner` (seksjonen viser aldri hvem som har ført hva), ingen andre nøkler", () => {
    expect(Object.keys(connectorDebtInput(measures())).sort()).toEqual(["api", "auth", "auth_window_days", "built", "connector_id", "ledger", "sync", "window_days"]);
  });

  it("journalen sendes uendret videre: `null` (kunne ikke leses) er ukjent og `[]` (lest, ingen hendelser) er målt null", () => {
    expect(connectorDebtInput(measures({ ledger: null })).ledger).toBeNull();
    expect(connectorDebtInput(measures({ ledger: [] })).ledger).toEqual([]);
    const unreadable = computeConnectorDebt(connectorDebtInput(measures({ ledger: null, auditRows: [auditRow("github.read_issues", { auth_failures_7d: 0 })], health: healthOf("healthy") })));
    expect(unreadable.unmeasured_factors).toEqual(expect.arrayContaining(["maintenance_hours", "incident_count", "api_changes"]));
    expect(unreadable.level).toBe("unknown"); // kun auth er målt: for lite til å si noe, ALDRI «lav gjeld»
    const readEmpty = computeConnectorDebt(connectorDebtInput(measures({ ledger: [], auditRows: [auditRow("github.read_issues", { auth_failures_7d: 0 })], health: healthOf("healthy") })));
    expect(readEmpty.level).toBe("low");
  });

  describe("auth", () => {
    const counted = (n: number, key = "github.read_issues"): AuditToolRow => auditRow(key, { auth_failures_7d: n });

    it("revisjonssporet kunne ikke leses (`null`) => ukjent", () => {
      expect(connectorDebtInput(measures({ auditRows: null, health: healthOf("healthy") })).auth).toBeNull();
    });

    it("en modellleverandør har ingen auth-måling fra revisjonssporet (kallene står i kostnadsradene) => ukjent, selv med rader", () => {
      expect(connectorDebtInput(measures({ isModelProvider: true, auditRows: [counted(5)], health: healthOf("healthy") })).auth).toBeNull();
    });

    it("rader uten auth-telling (over grensen) => ukjent; en blanding regnes også som ukjent (aldri en delvis telling)", () => {
      expect(connectorDebtInput(measures({ auditRows: [auditRow("github.read_issues")], health: healthOf("healthy") })).auth).toBeNull();
      expect(connectorDebtInput(measures({ auditRows: [counted(2), auditRow("github.read_prs")], health: healthOf("healthy") })).auth).toBeNull();
    });

    it("ingen rader OG ingen helsemåling => ukjent (ingen kall og ingen helsesveip er IKKE «0 feil»)", () => {
      expect(connectorDebtInput(measures({ auditRows: [], health: null })).auth).toBeNull();
    });

    it("ingen rader men en helsemåling => målt 0 feil med helsen", () => {
      expect(connectorDebtInput(measures({ auditRows: [], health: healthOf("healthy") })).auth).toEqual({ failures_in_window: 0, current_health: "healthy" });
    });

    it("rader men ingen helse => tallet er målt, helsen er null; flere handlinger summeres", () => {
      expect(connectorDebtInput(measures({ auditRows: [counted(2), counted(1, "github.read_prs")], health: null })).auth).toEqual({ failures_in_window: 3, current_health: null });
    });

    it("en pågående auth-feil (helse auth_failed) følger med og gir alltid høy auth-faktor", () => {
      const input = connectorDebtInput(measures({ auditRows: [counted(0)], health: healthOf("auth_failed") }));
      expect(input.auth).toEqual({ failures_in_window: 0, current_health: "auth_failed" });
      const debt = computeConnectorDebt(input);
      expect(debt.factors.find((f) => f.id === "auth_failures")).toMatchObject({ level: "high", value: 0 });
      expect(debt.factors.find((f) => f.id === "auth_failures")?.detail_no).toContain("siste 7 døgn");
    });
  });

  describe("synk", () => {
    it("ingen daglig synk-jobb => `null` (ukjent: connectoren har ingenting å være forsinket med)", () => {
      expect(connectorDebtInput(measures({ jobs: [] })).sync).toBeNull();
    });

    it("forsinkelsen er den STØRSTE målte (som senterets `sync_lag_hours`), forventet intervall er 24 t", () => {
      expect(connectorDebtInput(measures({ jobs: [job(3), job(30), job(null)] })).sync).toEqual({ lag_hours: 30, expected_interval_hours: 24 });
    });

    it("en jobb uten målt forsinkelse => jobben finnes, men forsinkelsen er ukjent (`lag_hours: null`)", () => {
      expect(connectorDebtInput(measures({ jobs: [job(null), job(null)] })).sync).toEqual({ lag_hours: null, expected_interval_hours: 24 });
    });

    it("tre ganger forventet intervall er høy synk-forsinkelse i modellen", () => {
      const debt = computeConnectorDebt(connectorDebtInput(measures({ jobs: [job(80)] })));
      expect(debt.factors.find((f) => f.id === "sync_lag")).toMatchObject({ level: "high", value: 80 });
    });
  });

  describe("API-fakta og utfasing", () => {
    const FACT: ConnectorApiFact = { api_version: "API v9", evidence: { file: "x", needle: "y" } };

    it("uten API-fakta => ukjent (`null`)", () => {
      expect(connectorDebtInput(measures({ apiFact: undefined })).api).toBeNull();
    });

    it("API-fakta uten utfasing => versjonen er kjent, utfasing er IKKE dokumentert (modellen sier da «ukjent», aldri «ingen utfasing»)", () => {
      expect(connectorDebtInput(measures({ apiFact: FACT })).api).toEqual({ version_known: true, deprecation_documented: false });
      const debt = computeConnectorDebt(connectorDebtInput(measures({ apiFact: FACT })));
      expect(debt.factors.find((f) => f.id === "deprecation_risk")).toMatchObject({ level: "unknown", value: null });
    });

    it("en dokumentert, ikke-håndtert utfasing => kjent høy utfasingsrisiko", () => {
      const open: ConnectorApiFact = { ...FACT, deprecation_no: "syntetisk åpen utfasing" };
      expect(connectorDebtInput(measures({ apiFact: open })).api).toEqual({ version_known: true, deprecation_documented: true });
      expect(computeConnectorDebt(connectorDebtInput(measures({ apiFact: open }))).factors.find((f) => f.id === "deprecation_risk")).toMatchObject({ level: "high", value: 1 });
    });

    it("en utfasing som er HÅNDTERT i koden (`deprecation_resolved`, Todoist) teller ikke som åpen risiko - ellers ville en for lengst utført migrering gi permanent «høy gjeld»", () => {
      const todoist = CONNECTOR_API_FACTS["todoist"]!;
      expect(todoist.deprecation_no).toBeDefined();
      expect(todoist.deprecation_resolved).toBe(true);
      expect(connectorDebtInput(measures({ connector_id: "todoist", apiFact: todoist })).api).toEqual({ version_known: true, deprecation_documented: false });
    });

    it("`deprecation_resolved` finnes kun sammen med en dokumentert utfasing, og INGEN connector i den ekte tabellen har en åpen, dokumentert utfasing (ellers står den høyt i seksjonen til noen tar stilling)", () => {
      for (const [id, fact] of Object.entries(CONNECTOR_API_FACTS)) {
        if (fact.deprecation_resolved === true) expect(fact.deprecation_no, id).toBeDefined();
        expect(connectorDebtInput(measures({ connector_id: id, apiFact: fact })).api?.deprecation_documented, id).toBe(false);
      }
    });
  });
});

describe("buildDebtSection: seksjonen er rangert, har kun id-er, statiske navn, tall og minutter, og er ærlig om det den ikke vet", () => {
  const input = (over: Partial<ConnectorDebtMeasures>) => computeConnectorDebt(connectorDebtInput(measures(over)));
  const ok = auditRow("github.read_issues", { auth_failures_7d: 0 });
  const HIGH = input({
    connector_id: "github",
    ledger: [{ event_kind: "incident", events: 2, minutes: 120 }, { event_kind: "outage", events: 1, minutes: 30 }, { event_kind: "api_change", events: 1, minutes: 100 }],
    auditRows: [ok], health: healthOf("healthy")
  });
  const REVIEW = input({ connector_id: "stripe", ledger: [{ event_kind: "incident", events: 2, minutes: 600 }], auditRows: [auditRow("stripe.read_balance", { auth_failures_7d: 0 })], health: healthOf("healthy") });
  const MODERATE = input({ connector_id: "slack", ledger: [{ event_kind: "manual_fix", events: 1, minutes: 200 }], auditRows: [auditRow("slack.get_bot_info", { auth_failures_7d: 1 })], health: healthOf("healthy") });
  const LOW = input({ connector_id: "notion", ledger: [], auditRows: [auditRow("notion.search", { auth_failures_7d: 0 })], health: healthOf("healthy") });
  const UNKNOWN = input({ connector_id: "trello", ledger: null, auditRows: null });
  const entries = [
    { label: "Trello", debt: UNKNOWN }, { label: "Notion", debt: LOW }, { label: "Slack", debt: MODERATE }, { label: "Stripe", debt: REVIEW }, { label: "GitHub", debt: HIGH }
  ];
  const section = (over: Partial<Parameters<typeof buildDebtSection>[0]> = {}): ControlSection => buildDebtSection({ entries, notAssessed: 0, unmatched: { events: 0, minutes: 0 }, gaps: [], nowIso: NOW_ISO, ...over });

  it("modellens nivåer for eksempeldataene er de forventede (så testene under ikke måler tomt)", () => {
    expect([HIGH, REVIEW, MODERATE, LOW, UNKNOWN].map((d) => [d.connector_id, d.level, d.score])).toEqual([["github", "high", 50], ["stripe", "high", 38], ["slack", "moderate", 25], ["notion", "low", 0], ["trello", "unknown", null]]);
    expect(REVIEW.review_for_retirement).toBe(true);
    expect(HIGH.review_for_retirement).toBe(false);
  });

  it("seksjonen heter `debt`, er målt, og har id-en connectoren har i resten av senteret", () => {
    const s = section();
    expect(s).toMatchObject({ id: "debt", measured: true });
    expect(s.items.map((i) => i.id)).toEqual(["github", "stripe", "slack", "notion", "trello"]); // høyest gjeld først, ukjent sist
  });

  it("status per element: høy => WARN (aldri FAIL: gjeld er rådgivende), ukjent => UNKNOWN, resten OK; seksjonen er verst av dem", () => {
    const s = section();
    expect(s.items.map((i) => [i.id, i.status])).toEqual([["github", "WARN"], ["stripe", "WARN"], ["slack", "OK"], ["notion", "OK"], ["trello", "UNKNOWN"]]);
    expect(s.status).toBe("WARN");
    expect(section({ entries: [{ label: "Notion", debt: LOW }] }).status).toBe("OK");
    expect(section({ entries: [{ label: "Trello", debt: UNKNOWN }, { label: "Notion", debt: LOW }] }).status).toBe("UNKNOWN");
  });

  it("faktaene for et element er KUN skalarer, id-er, nivå og tall (timer/minutter/antall) - eksakt liste", () => {
    const github = section().items.find((i) => i.id === "github")!;
    expect(github.label).toBe("GitHub");
    expect(github.facts).toEqual({
      debt_level: "high", debt_score: 50, measured_factors: 4, unmeasured_factors: "sync_lag, deprecation_risk",
      maintenance_hours_30d: 4.2, incidents_30d: 3, api_changes_30d: 1, auth_failures_7d: 0, sync_lag_hours: null, deprecation_documented: null, review_for_retirement: false
    });
    expect(Object.values(github.facts ?? {}).every((v) => v === null || ["string", "number", "boolean"].includes(typeof v))).toBe(true);
    const unknown = section().items.find((i) => i.id === "trello")!;
    expect(unknown.facts).toMatchObject({ debt_level: "unknown", debt_score: null, measured_factors: 0, maintenance_hours_30d: null, incidents_30d: null, auth_failures_7d: null });
  });

  it("utfasing er kun kjent-høy (`true`) eller ukjent (`null`) i faktaene - aldri `false`", () => {
    const open = input({ connector_id: "oppfaset", ledger: [], apiFact: { api_version: "v", deprecation_no: "åpen", evidence: { file: "x", needle: "y" } } });
    const s = section({ entries: [{ label: "Åpen", debt: open }, { label: "GitHub", debt: HIGH }] });
    expect(s.items.find((i) => i.id === "oppfaset")?.facts?.["deprecation_documented"]).toBe(true);
    expect(s.items.find((i) => i.id === "github")?.facts?.["deprecation_documented"]).toBeNull();
    expect(s.items.map((i) => i.facts?.["deprecation_documented"])).not.toContain(false);
  });

  it("detaljen har anbefalingen, det som er målt og det som ikke er målt (med norske navn) - og aldri en eier", () => {
    const github = section().items.find((i) => i.id === "github")!;
    expect(github.detail_no).toContain("Høy gjeld");
    expect(github.detail_no).toContain("Målt:");
    expect(github.detail_no).toContain("3 hendelse(r) (incident/outage) siste 30 døgn");
    expect(github.detail_no).toContain("0 auth-feil siste 7 døgn");
    expect(github.detail_no).toContain("Ikke målt: synk-forsinkelse, utfasingsrisiko.");
    expect(section().items.find((i) => i.id === "trello")!.detail_no).toContain("For lite målt til å si noe");
    expect(JSON.stringify(section())).not.toContain("Vedlikeholdseier");
  });

  it("sammendraget teller nivåene, peker på gjentatt vedlikeholdskostnad (uten å avgjøre noe) og kaller seg et grovt sorteringsverktøy", () => {
    const s = section();
    expect(s.summary_no).toContain("5 tilkoblinger vurdert: 2 høy, 1 moderat, 1 lav, 1 ikke nok målt.");
    expect(s.summary_no).toContain("Gjentatt vedlikeholdskostnad (se på; ingen beslutning): Stripe.");
    expect(s.summary_no).toContain("Grovt sorteringsverktøy, ikke en dom.");
    expect(s.summary_no).not.toContain("ikke vurdert");
    expect(s.summary_no).not.toContain("Kunne ikke leses");
  });

  it("ikke-vurderte tilkoblinger og journalhendelser på ukjente navn telles i sammendraget (aldri stille utelatt)", () => {
    const s = section({ notAssessed: 3, unmatched: { events: 4, minutes: 40 } });
    expect(s.summary_no).toContain("3 bygde tilkoblinger er ikke vurdert (ikke konfigurert eller ikke målt).");
    expect(s.summary_no).toContain("4 journalhendelser (40 min) står på navn som ikke finnes i registeret og er ikke regnet med.");
  });

  it("journalhendelser på connectorer som ikke er bygget (backlog) står som egen post i sammendraget: aldri stille utelatt og aldri blandet med ukjente navn", () => {
    const only = section({ notBuilt: { events: 3, minutes: 95 } });
    expect(only.summary_no).toContain("3 journalhendelser (95 min) står på connectorer som ikke er bygget (backlog) og er ikke regnet med.");
    expect(only.summary_no).not.toContain("ikke finnes i registeret");
    // begge postene samtidig: hver med sine egne tall (ikke slått sammen)
    const both = section({ unmatched: { events: 4, minutes: 40 }, notBuilt: { events: 3, minutes: 95 } });
    expect(both.summary_no).toContain("4 journalhendelser (40 min) står på navn som ikke finnes i registeret og er ikke regnet med.");
    expect(both.summary_no).toContain("3 journalhendelser (95 min) står på connectorer som ikke er bygget (backlog) og er ikke regnet med.");
    // ingen hendelser (eller feltet utelatt): ingen post
    for (const none of [section(), section({ notBuilt: { events: 0, minutes: 0 } })]) expect(none.summary_no).not.toContain("ikke er bygget");
    // posten følger antall hendelser, ikke minutter
    expect(section({ notBuilt: { events: 2, minutes: 0 } }).summary_no).toContain("2 journalhendelser (0 min) står på connectorer som ikke er bygget (backlog)");
    // et tall som ikke er regnet med endrer aldri seksjonens status eller radene
    expect(only.status).toBe(section().status);
    expect(only.items).toEqual(section().items);
  });

  it("en kilde som ikke kunne leses gjør seksjonen UKJENT (gulv) og står i sammendraget; uten brudd er gulvet OK", () => {
    const s = section({ entries: [{ label: "Notion", debt: LOW }], gaps: ["revisjonssporet (DatabaseError)", "jobbtilstanden (DatabaseError)"] });
    expect(s.status).toBe("UNKNOWN");
    expect(s.summary_no).toContain("Kunne ikke leses: revisjonssporet (DatabaseError), jobbtilstanden (DatabaseError) - berørte faktorer er ukjente.");
    expect(section({ entries: [{ label: "Notion", debt: LOW }] }).status).toBe("OK");
  });

  it("et fullt sammendrag (klippet på 600 tegn) mister aldri hva som ikke kunne leses: setningen står rett etter opptellingen", () => {
    const longNames = Array.from({ length: 6 }, (_, n) => ({ label: `Tilkobling med et veldig langt visningsnavn nummer ${n}`, debt: { ...REVIEW, connector_id: `lang-${n}` } }));
    const gaps = ["revisjonssporet (DatabaseError:57P01)", "jobbtilstanden (DatabaseError:57P01)", "credential-kilden (87 av 88 legitimasjoner kunne ikke måles; kilden er utilgjengelig)"];
    const s = section({ entries: longNames, gaps, notAssessed: 999, unmatched: { events: 99999, minutes: 9999999 }, notBuilt: { events: 99999, minutes: 9999999 } });
    expect(s.summary_no).toHaveLength(600);
    expect(s.summary_no.endsWith("…")).toBe(true);
    expect(s.summary_no.startsWith(`6 tilkoblinger vurdert: 6 høy, 0 moderat, 0 lav, 0 ikke nok målt. Kunne ikke leses: ${gaps.join(", ")} - berørte faktorer er ukjente. Gjentatt vedlikeholdskostnad`)).toBe(true);
  });

  it("ingen vurderte tilkoblinger er en ærlig tom seksjon (ikke «0 av 0 høy»)", () => {
    const s = section({ entries: [], notAssessed: 2 });
    expect(s.items).toEqual([]);
    expect(s.summary_no).toContain("Ingen konfigurerte tilkoblinger å vurdere.");
    expect(s.summary_no).toContain("2 bygde tilkoblinger er ikke vurdert");
  });

  it("kilden er oppgitt (journal per hendelsestype, revisjonsspor, jobber, API-fakta, SDK) og observasjonstidspunktet følger bygget", () => {
    const s = section();
    expect(s.source).toContain("connector_maintenance_log");
    expect(s.source).toContain("audit_events");
    expect(s.source).toContain("@jarvis/connector-sdk");
    expect(s.observed_at).toBe(NOW_ISO);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// B. Hele senteret mot en skriptet pool
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
const defs = productionToolDefinitions();
const REGISTRY5 = ["github", "gmail", "anthropic", "slack", "apple_music"].map((id) => CONNECTOR_REGISTRY.find((c) => c.id === id)!);
const refsOf = (id: string): string[] => CONNECTOR_REGISTRY.find((c) => c.id === id)!.credential_refs;
const PRESENT = new Set([...refsOf("github"), ...refsOf("gmail"), ...refsOf("anthropic")]);
const JOB_NAMES = [...new Set([CONNECTOR_HEALTH_SWEEP_JOB, ...Object.values(CONNECTOR_SYNC_JOBS).flat()])];
const KIND_ROWS = [
  { connector_id: "github", event_kind: "incident", events: 2, minutes: 120 },
  { connector_id: "github", event_kind: "outage", events: 1, minutes: 30 },
  { connector_id: "github", event_kind: "api_change", events: 1, minutes: 100 },
  { connector_id: "email", event_kind: "credential_rotation", events: 1, minutes: 20 },
  { connector_id: "gmail", event_kind: "manual_fix", events: 1, minutes: 40 },
  { connector_id: "legacy-tool", event_kind: "manual_fix", events: 4, minutes: 40 }
];
const BASE_ROWS = [
  { connector_id: "github", events: 4, minutes: 250, last_at: ago(24 * H), last_kind: "api_change", last_by: "person-hemmelig" },
  { connector_id: "email", events: 1, minutes: 20, last_at: ago(48 * H), last_kind: "credential_rotation", last_by: "person-hemmelig" },
  { connector_id: "gmail", events: 1, minutes: 40, last_at: ago(72 * H), last_kind: "manual_fix", last_by: "person-hemmelig" },
  { connector_id: "legacy-tool", events: 4, minutes: 40, last_at: ago(96 * H), last_kind: "manual_fix", last_by: "person-hemmelig" }
];
const COUNT_ROWS = [
  { tool_id: "github", action: "read_issues", last_ok_at: ago(2 * H), last_fail_at: null, ok_24h: 3, fail_24h: 0 },
  { tool_id: "email", action: "read_inbox", last_ok_at: ago(10 * H), last_fail_at: ago(5 * H), ok_24h: 1, fail_24h: 3 }
];
const AUTH_GROUPS = [
  { tool_id: "email", action: "read_inbox", reason: "gmail_http_401 token avvist", n: 2 },
  { tool_id: "email", action: "read_inbox", reason: "gmail_http_403 forbidden", n: 1 },
  { tool_id: "email", action: "read_inbox", reason: "gmail_http_500 upstream", n: 5 }
];

interface Script { kinds?: ScriptedRule["rows"]; base?: ScriptedRule["rows"]; groups?: ScriptedRule["rows"]; counts?: ScriptedRule["rows"] }
function rulesFor(s: Script = {}): ScriptedRule[] {
  return [
    { match: /DISTINCT ON \(tool_id, action\)/, rows: [{ tool_id: "email", action: "read_inbox", reason: "gmail_http_401 token avvist" }] },
    { match: /GROUP BY tool_id, action, reason/, rows: s.groups ?? AUTH_GROUPS },
    { match: /FROM audit_events[\s\S]*GROUP BY tool_id, action/, rows: s.counts ?? COUNT_ROWS },
    { match: /FROM cost_events/, rows: [] },
    { match: /FROM scheduler_state/, rows: JOB_NAMES.map((job_name) => ({ job_name, last_completed_at: ago(2 * H), last_open: false, last_had_error: false, last_attempts: 1 })) },
    { match: /GROUP BY connector_id, event_kind/, rows: s.kinds ?? KIND_ROWS },
    { match: /FROM connector_maintenance_log/, rows: s.base ?? BASE_ROWS }
  ];
}
/** `present` = hvilke credential-referanser som finnes; `null` = credential-kilden kan ikke svare (tri-state: ukjent, aldri «mangler»). */
const gatewayFor = (present: ReadonlySet<string> | null): never => ({
  secretPresence: async (ref: string) => (present === null ? null : present.has(ref)),
  secretsHealth: () => (present === null ? "unavailable" : "healthy"),
  health: new Map([["github", { state: "healthy", at: ago(H) }], ["email", { state: "healthy", at: ago(H) }]]),
  list: () => defs,
  get: (t: string, a: string) => defs.find((d) => d.tool_id === t && d.action === a)
}) as never;
const gatewayStub = gatewayFor(PRESENT);
const ownerControlsStub = { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] };

async function build(pool: ScriptedPool, debtSection: boolean, connectors: typeof REGISTRY5 = REGISTRY5): Promise<ControlCenterReport> {
  const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
  registry.register(createIntegrationCenter({ pool: pool.asPool(), registry: connectors, toolGateway: gatewayStub, ownerControls: ownerControlsStub, ...(debtSection ? { debtSection: true as const } : {}) }));
  return (await registry.report("integration", identity)) as ControlCenterReport;
}
const SIX = ["live", "configured_other", "not_configured", "maintenance", "jobs", "backlog"];
const NEW_QUERIES = [/GROUP BY connector_id, event_kind/, /GROUP BY tool_id, action, reason/];
const section = (r: ControlCenterReport, id: string): ControlSection => {
  const s = r.sections.find((x) => x.id === id);
  if (!s) throw new Error(`mangler seksjon ${id}`);
  return s;
};

describe("senteret med gjeld AV: nøyaktig WP-H0", () => {
  it("seks seksjoner i H0-rekkefølge, og INGEN av de nye spørringene kjører", async () => {
    const pool = new ScriptedPool(rulesFor());
    const r = await build(pool, false);
    expect(r.sections.map((s) => s.id)).toEqual(SIX);
    for (const re of NEW_QUERIES) expect(pool.queries.filter((q) => re.test(q.sql)), String(re)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("debt");
  });

  it("den ene vedlikeholdsspørringen og de to revisjonsspørringene fra H0 kjører uendret (ett av hvert)", async () => {
    const pool = new ScriptedPool(rulesFor());
    await build(pool, false);
    expect(pool.queries.filter((q) => /FROM connector_maintenance_log/.test(q.sql))).toHaveLength(1);
    expect(pool.queries.filter((q) => /FROM audit_events/.test(q.sql))).toHaveLength(2);
  });
});

describe("senteret med gjeld PÅ: syv seksjoner, `debt` SIST, de seks første UENDRET", () => {
  it("seksjonsrekkefølgen er H0 + debt, og de seks første er identiske med AV-rapporten (PÅ endrer ingenting ved siden av)", async () => {
    const off = await build(new ScriptedPool(rulesFor()), false);
    const on = await build(new ScriptedPool(rulesFor()), true);
    expect(on.sections.map((s) => s.id)).toEqual([...SIX, "debt"]);
    expect(on.sections.slice(0, 6)).toEqual(off.sections);
    expect(on.actions).toEqual(off.actions);
  });

  it("de to nye spørringene kjører, én gang hver, under identitetens tenant og med riktige vinduer (journal 30 døgn, auth-feil 7 døgn) og en begrenset gruppetelling", async () => {
    const pool = new ScriptedPool(rulesFor());
    await build(pool, true);
    const kinds = pool.queries.filter((q) => /GROUP BY connector_id, event_kind/.test(q.sql));
    const groups = pool.queries.filter((q) => /GROUP BY tool_id, action, reason/.test(q.sql));
    expect(kinds).toHaveLength(1);
    expect(groups).toHaveLength(1);
    expect(kinds[0]!.tenant).toBe(identity.tenant_id);
    expect(groups[0]!.tenant).toBe(identity.tenant_id);
    expect(kinds[0]!.params).toEqual([identity.tenant_id, new Date(NOW.getTime() - 30 * 24 * H)]);
    expect(groups[0]!.params).toEqual([identity.tenant_id, new Date(NOW.getTime() - 7 * 24 * H), AUTH_FAILURE_GROUP_LIMIT + 1]);
    // kun lesing: ingen skriving
    for (const q of pool.queries) expect(q.sql, q.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER)\b/i);
  });

  it("gjeldsseksjonen: GitHub og Gmail høy, modellleverandøren lav, ukonfigurert tilkobling telt som ikke vurdert; tall fra journalen og auth-feil klassifisert fra revisjonsårsakene", async () => {
    const r = await build(new ScriptedPool(rulesFor()), true);
    const debt = section(r, "debt");
    expect(debt.items.map((i) => [i.id, i.status])).toEqual([["github", "WARN"], ["gmail", "WARN"], ["anthropic", "OK"]]);
    const by = (id: string) => debt.items.find((i) => i.id === id)!.facts!;
    expect(by("github")).toMatchObject({ debt_level: "high", maintenance_hours_30d: 4.2, incidents_30d: 3, api_changes_30d: 1, auth_failures_7d: 0, sync_lag_hours: null });
    // Gmail: 401 (2) + 403 (1) er auth; 500 (5) er nettverk og telles ikke. Journalen: 'email' og 'gmail' er samme connector (60 min = 1 time).
    expect(by("gmail")).toMatchObject({ debt_level: "high", maintenance_hours_30d: 1, incidents_30d: 0, auth_failures_7d: 3, sync_lag_hours: 2 });
    // modellleverandør: journalen er målt (ingen hendelser), men auth kommer fra kostnadsradene og er ikke målt her
    expect(by("anthropic")).toMatchObject({ debt_level: "low", maintenance_hours_30d: 0, auth_failures_7d: null, sync_lag_hours: null });
    expect(by("anthropic")["unmeasured_factors"]).toContain("auth_failures");
    expect(debt.summary_no).toContain("3 tilkoblinger vurdert: 2 høy, 0 moderat, 1 lav, 0 ikke nok målt.");
    expect(debt.summary_no).toContain("1 bygde tilkoblinger er ikke vurdert"); // slack: ikke konfigurert, ingen hendelser
    expect(debt.summary_no).toContain("4 journalhendelser (40 min) står på navn som ikke finnes i registeret");
    expect(debt.status).toBe("WARN");
  });

  it("seksjonen lekker aldri hvem som førte hva (`recorded_by`), feiltekst eller journalens begrunnelse", async () => {
    const r = await build(new ScriptedPool(rulesFor()), true);
    const text = JSON.stringify(section(r, "debt"));
    expect(text).not.toContain("person-hemmelig");
    expect(text).not.toContain("token avvist");
    expect(text).not.toContain("upstream");
    expect(text).not.toContain("recorded_by");
    expect(text).not.toContain("maintenance_owner");
    // ...mens vedlikeholdsseksjonen (H0) fortsatt viser eieren slik den alltid har gjort
    expect(JSON.stringify(section(r, "maintenance"))).toContain("person-hemmelig");
  });

  it("tom journal (lest, ingen hendelser) og ingen auth-feil gir lav gjeld på det som er målt - ikke ukjent", async () => {
    const r = await build(new ScriptedPool(rulesFor({ kinds: [], base: [], groups: [] })), true);
    const debt = section(r, "debt");
    expect(debt.items.map((i) => i.facts?.["debt_level"])).toEqual(["low", "low", "low"]);
    expect(debt.items.find((i) => i.id === "github")!.facts).toMatchObject({ maintenance_hours_30d: 0, incidents_30d: 0, api_changes_30d: 0 });
    expect(debt.status).toBe("OK");
  });

  it("journal på en connector som ikke er bygget (backlog): vedlikeholdsseksjonen viser den, gjeldsseksjonen teller den som egen post - og tallene går opp", async () => {
    const kinds = [...KIND_ROWS, { connector_id: "apple_music", event_kind: "manual_fix", events: 2, minutes: 70 }, { connector_id: "apple_music", event_kind: "incident", events: 1, minutes: 25 }];
    const base = [...BASE_ROWS, { connector_id: "apple_music", events: 3, minutes: 95, last_at: ago(12 * H), last_kind: "incident", last_by: "person-hemmelig" }];
    const withBacklog = await build(new ScriptedPool(rulesFor({ kinds, base })), true);
    const without = await build(new ScriptedPool(rulesFor()), true);
    const debt = section(withBacklog, "debt");
    expect(debt.summary_no).toContain("3 journalhendelser (95 min) står på connectorer som ikke er bygget (backlog) og er ikke regnet med.");
    // ukjente navn har fortsatt bare sine egne tall (legacy-tool), og de vurderte radene er identiske med kjøringen uten backlog-hendelser
    expect(debt.summary_no).toContain("4 journalhendelser (40 min) står på navn som ikke finnes i registeret og er ikke regnet med.");
    expect(debt.items).toEqual(section(without, "debt").items);
    expect(debt.items.map((i) => i.id)).not.toContain("apple_music");
    expect(section(without, "debt").summary_no).not.toContain("ikke er bygget");
    // vedlikeholdsseksjonen (H0) viser de samme 95 min på backlog-connectoren, og totalen er de vurderte (250 + 60) + ukjente navn (40) + backlog (95)
    const maint = section(withBacklog, "maintenance");
    expect(maint.items.find((i) => i.id === "apple_music")!.facts).toMatchObject({ minutes_30d: 95, events_30d: 3 });
    expect(maint.summary_no).toContain(`${250 + 60 + 40 + 95} min totalt`);
    // gjeld AV: ingen gjeldsseksjon, og vedlikeholdsseksjonen er den samme
    const off = await build(new ScriptedPool(rulesFor({ kinds, base })), false);
    expect(off.sections.map((s) => s.id)).toEqual(SIX);
    expect(section(off, "maintenance")).toEqual(maint);
  });

  it("hendelser på 0 minutter (lovlig i journalen) blir aldri stille borte: ukjente navn, ikke-bygde connectorer (begge backlog-kategoriene) og en ukonfigurert tilkobling", async () => {
    // Ingen connector i det ekte registeret står i `backlog_d64_gate` akkurat nå (de seks er bygget), så kategorien prøves på en syntetisk oppføring.
    const gated = { ...CONNECTOR_REGISTRY.find((c) => c.id === "apple_music")!, id: "synthetic_gate", display_name: "Syntetisk portlåst", category: "backlog_d64_gate" as const };
    const zeroMinutes = [["slack", "incident", 1], ["apple_music", "manual_fix", 2], ["synthetic_gate", "incident", 3], ["ukjent-navn", "manual_fix", 4]] as const;
    const kinds = zeroMinutes.map(([connector_id, event_kind, events]) => ({ connector_id, event_kind, events, minutes: 0 }));
    const base = zeroMinutes.map(([connector_id, event_kind, events]) => ({ connector_id, events, minutes: 0, last_at: ago(H), last_kind: event_kind, last_by: "person-hemmelig" }));
    const debt = section(await build(new ScriptedPool(rulesFor({ kinds, base })), true, [...REGISTRY5, gated]), "debt");
    expect(debt.summary_no).toContain("4 journalhendelser (0 min) står på navn som ikke finnes i registeret og er ikke regnet med.");
    expect(debt.summary_no).toContain("5 journalhendelser (0 min) står på connectorer som ikke er bygget (backlog) og er ikke regnet med.");
    // slack er ikke konfigurert, men har en hendelse i journalen: vurdert, ikke bare telt
    expect(debt.items.map((i) => i.id)).toContain("slack");
    expect(debt.summary_no).not.toContain("er ikke vurdert");
    expect(debt.items.map((i) => i.id)).not.toContain("synthetic_gate");
  });
});

describe("auth-tellingens grense: over grensen er den ikke målt for noen (aldri en delvis telling)", () => {
  // Årsakene er sifferfrie: et tall som 401/403 i teksten ville klassifiseres som auth (og være en feil i testdataene, ikke i koden).
  const letters = (i: number): string => String(i).replace(/\d/g, (d) => "abcdefghij"[Number(d)] ?? "x");
  const groupsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ tool_id: "email", action: "read_inbox", reason: `arsak-${letters(i)}`, n: 1 }));
  // Tom journal, så ingen tilkobling er høy av andre grunner: da er det kun den manglende auth-målingen som avgjør seksjonsstatusen (WARN slår UNKNOWN i `worstStatus`).
  const EMPTY: Script = { kinds: [], base: [] };

  it(`nøyaktig ${AUTH_FAILURE_GROUP_LIMIT} grupper er fortsatt talt (grensen er inklusiv)`, async () => {
    const r = await build(new ScriptedPool(rulesFor({ ...EMPTY, groups: groupsOf(AUTH_FAILURE_GROUP_LIMIT) })), true);
    const debt = section(r, "debt");
    expect(debt.items.find((i) => i.id === "gmail")!.facts).toMatchObject({ auth_failures_7d: 0 });
    expect(debt.summary_no).not.toContain("ikke talt");
    expect(debt.status).toBe("OK");
  });

  it(`${AUTH_FAILURE_GROUP_LIMIT + 1} grupper: auth-feil er ikke talt for NOEN tilkobling, seksjonen er UKJENT, og sammendraget sier hvorfor`, async () => {
    const r = await build(new ScriptedPool(rulesFor({ ...EMPTY, groups: groupsOf(AUTH_FAILURE_GROUP_LIMIT + 1) })), true);
    const debt = section(r, "debt");
    for (const id of ["github", "gmail"]) {
      expect(debt.items.find((i) => i.id === id)!.facts, id).toMatchObject({ auth_failures_7d: null });
      expect(String(debt.items.find((i) => i.id === id)!.facts?.["unmeasured_factors"]), id).toContain("auth_failures");
    }
    expect(debt.summary_no).toContain(`auth-feil (over ${AUTH_FAILURE_GROUP_LIMIT} ulike feilgrupper i revisjonssporet - ikke talt)`);
    expect(debt.status).toBe("UNKNOWN");
  });

  it("ingen revisjonsrader i det hele tatt er ikke «over grensen»: ingen brudd, auth er målt 0 der helse finnes", async () => {
    const r = await build(new ScriptedPool(rulesFor({ counts: [], groups: [] })), true);
    const debt = section(r, "debt");
    expect(debt.summary_no).not.toContain("ikke talt");
    expect(debt.items.find((i) => i.id === "github")!.facts).toMatchObject({ auth_failures_7d: 0 });
  });
});

describe("kilder som svikter gir ukjent gjeld, aldri lav gjeld", () => {
  // Syntetiske lekkasjekanarier, satt sammen ved kjøring (aldri en bokstavelig hemmelighetsformet streng i kilden): en feilmelding med verdi og vert skal aldri nå utdata.
  const LEAK_VALUE = ["canary", "i2a", "leak"].join("-");
  const LEAK_HOST = ["192", "0", "2", "9"].join(".");
  const boom = (): Error => Object.assign(new Error(`connect ECONNREFUSED ${LEAK_HOST}:5432 ${["pass", "word"].join("")}=${LEAK_VALUE}`), { name: "DatabaseError" });

  it.each([
    ["fordelingen per hendelsestype", { kinds: boom() }],
    ["auth-feil gruppert per årsak", { groups: boom() }]
  ] as const)("feiler den nye spørringen for %s, er de seks H0-seksjonene og handlingene lik en vellykket kjøring", async (_name, script) => {
    const ok = await build(new ScriptedPool(rulesFor()), true);
    const broken = await build(new ScriptedPool(rulesFor(script)), true);
    expect(broken.sections.map((s) => s.id)).toEqual([...SIX, "debt"]);
    expect(broken.sections.slice(0, 6)).toEqual(ok.sections.slice(0, 6));
    expect(broken.actions).toEqual(ok.actions);
    expect(JSON.stringify(broken)).not.toContain(LEAK_VALUE);
    expect(JSON.stringify(broken)).not.toContain(LEAK_HOST);
  });

  it("auth-tellingen alene feiler: journalfaktorene er målt, auth er ukjent, og sammendraget nevner auth-feil (ikke hele revisjonssporet og ikke «over grensen»)", async () => {
    const r = await build(new ScriptedPool(rulesFor({ groups: boom() })), true);
    const debt = section(r, "debt");
    expect(debt.items.find((i) => i.id === "github")!.facts).toMatchObject({ auth_failures_7d: null, incidents_30d: 3 });
    expect(debt.items.find((i) => i.id === "gmail")!.facts).toMatchObject({ auth_failures_7d: null });
    expect(debt.summary_no).toContain("Kunne ikke leses: auth-feil i revisjonssporet (DatabaseError)");
    expect(debt.summary_no).not.toContain("ikke talt");
    const quiet = await build(new ScriptedPool(rulesFor({ groups: boom(), kinds: [], base: [] })), true);
    expect(section(quiet, "debt").status).toBe("UNKNOWN");
  });

  it("uten `onExtraError` kaster leserne tilleggsspørringens feil videre (ingen stille «ikke målt» for en direkte kaller)", async () => {
    await expect(readToolAudit(new ScriptedPool(rulesFor({ groups: boom() })).asPool(), identity.tenant_id, NOW.getTime(), { authFailures: true })).rejects.toThrow("ECONNREFUSED");
    await expect(readMaintenance(new ScriptedPool(rulesFor({ kinds: boom() })).asPool(), identity.tenant_id, NOW.getTime(), { byKind: true })).rejects.toThrow("ECONNREFUSED");
  });

  it("med `onExtraError` gir en feilende fordeling radene UTEN `kinds` (utelatt, aldri en tom liste), og kategorien meldes", async () => {
    const categories: string[] = [];
    const rows = await readMaintenance(new ScriptedPool(rulesFor({ kinds: boom() })).asPool(), identity.tenant_id, NOW.getTime(), { byKind: true, onExtraError: (category) => { categories.push(category); } });
    expect(rows.map((r) => r.connector_id)).toEqual(["github", "email", "gmail", "legacy-tool"]);
    for (const row of rows) expect("kinds" in row).toBe(false);
    expect(categories).toEqual(["DatabaseError"]);
  });

  it("fordelingen per hendelsestype kan ikke leses: hele `debt` er `Ikke målt`, og feilmeldingen lekker ikke", async () => {
    const r = await build(new ScriptedPool(rulesFor({ kinds: boom() })), true);
    const debt = section(r, "debt");
    expect(debt).toMatchObject({ status: "UNKNOWN", measured: false, items: [] });
    expect(debt.summary_no).toBe("Ikke målt: kunne ikke leses (DatabaseError)");
    expect(JSON.stringify(r)).not.toContain(LEAK_VALUE);
    expect(JSON.stringify(r)).not.toContain(LEAK_HOST);
  });

  it("revisjonssporet kan ikke leses: journal-faktorene er fortsatt målt, auth er ukjent, og årsaken står i sammendraget; aldri OK", async () => {
    const r = await build(new ScriptedPool(rulesFor({ groups: boom(), counts: boom() })), true);
    const debt = section(r, "debt");
    expect(debt.summary_no).toContain("Kunne ikke leses: revisjonssporet (DatabaseError)");
    expect(debt.items.find((i) => i.id === "github")!.facts).toMatchObject({ auth_failures_7d: null, incidents_30d: 3 });
    expect(debt.status).toBe("WARN"); // GitHub er høy på journalen alene: WARN slår UNKNOWN (samme `worstStatus` som resten av senteret)
    expect(JSON.stringify(r)).not.toContain(LEAK_VALUE);
    // uten høye tilkoblinger er det den manglende målingen alene som avgjør: UKJENT, aldri OK
    const quiet = await build(new ScriptedPool(rulesFor({ groups: boom(), counts: boom(), kinds: [], base: [] })), true);
    expect(section(quiet, "debt").status).toBe("UNKNOWN");
  });

  it("jobbtilstanden kan ikke leses: synk-forsinkelsen er ukjent og årsaken står i sammendraget; uten høye tilkoblinger er seksjonen UKJENT", async () => {
    const failJobs = (rules: ScriptedRule[]): ScriptedRule[] => rules.map((rule) => (String(rule.match).includes("scheduler_state") ? { ...rule, rows: boom() } : rule));
    const r = await build(new ScriptedPool(failJobs(rulesFor())), true);
    const debt = section(r, "debt");
    expect(debt.summary_no).toContain("jobbtilstanden (DatabaseError)");
    expect(debt.items.find((i) => i.id === "gmail")!.facts).toMatchObject({ sync_lag_hours: null });
    expect(debt.status).toBe("WARN");
    const quiet = await build(new ScriptedPool(failJobs(rulesFor({ kinds: [], base: [], groups: [] }))), true);
    expect(section(quiet, "debt").status).toBe("UNKNOWN");
  });
});

describe("hvem som vurderes: konfigurerte, delvis konfigurerte eller med hendelser i journalen - resten telles kun", () => {
  // Ingen ekte tilkobling i registeret har to påkrevde legitimasjoner, så en syntetisk gir `partial` når bare den ene finnes.
  const TWO_PART = { id: "i2a_two_part", display_name: "To deler", category: "tool_gateway", credential_refs: ["I2A_FIXTURE_REF_A", "I2A_FIXTURE_REF_B"] } as unknown as (typeof REGISTRY5)[number];
  async function buildWith(gateway: never, rules: ScriptedRule[], withTwoPart = true): Promise<ControlCenterReport> {
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    registry.register(createIntegrationCenter({
      pool: new ScriptedPool(rules).asPool(), registry: withTwoPart ? [...REGISTRY5, TWO_PART] : REGISTRY5, toolGateway: gateway, ownerControls: ownerControlsStub, debtSection: true
    }));
    return (await registry.report("integration", identity)) as ControlCenterReport;
  }
  const QUIET: Script = { kinds: [], base: [], groups: [] };

  it("en delvis konfigurert tilkobling vurderes selv uten journalhendelser; en helt ukonfigurert uten hendelser telles kun", async () => {
    const r = await buildWith(gatewayFor(new Set([...PRESENT, "I2A_FIXTURE_REF_A"])), rulesFor(QUIET));
    const configured = Object.fromEntries(section(r, "not_configured").items.map((i) => [i.id, i.facts?.["configuration"]]));
    expect(configured).toEqual({ i2a_two_part: "partial", slack: "no" });
    const debt = section(r, "debt");
    expect(debt.items.map((i) => i.id).sort()).toEqual(["anthropic", "github", "gmail", "i2a_two_part"]);
    expect(debt.summary_no).toContain("4 tilkoblinger vurdert");
    expect(debt.summary_no).toContain("1 bygde tilkoblinger er ikke vurdert"); // slack
  });

  it("en helt ukonfigurert tilkobling MED hendelser i journalen vurderes (den kan ha kostet tid)", async () => {
    const rules = rulesFor({
      kinds: [{ connector_id: "slack", event_kind: "manual_fix", events: 1, minutes: 30 }],
      base: [{ connector_id: "slack", events: 1, minutes: 30, last_at: ago(24 * H), last_kind: "manual_fix", last_by: "person-hemmelig" }],
      groups: []
    });
    const debt = section(await buildWith(gatewayFor(PRESENT), rules, false), "debt");
    expect(debt.items.find((i) => i.id === "slack")!.facts).toMatchObject({ maintenance_hours_30d: 0.5 });
    expect(debt.summary_no).not.toContain("ikke vurdert");
  });

  it("credential-kilden kan ikke svare: ingenting er målt ukonfigurert, og seksjonen er UKJENT med årsaken i sammendraget (aldri OK)", async () => {
    const debt = section(await buildWith(gatewayFor(null), rulesFor(QUIET), false), "debt");
    expect(debt.items).toEqual([]);
    expect(debt.status).toBe("UNKNOWN");
    expect(debt.summary_no).toContain("Kunne ikke leses: credential-kilden");
  });
});

describe("leserne: standard er uendret H0, tilvalgene gir kun tilleggene", () => {
  it("`readToolAudit`/`readMaintenance` uten tilvalg kjører kun H0-spørringene og gir rader uten de nye feltene", async () => {
    const pool = new ScriptedPool(rulesFor());
    const audit = await readToolAudit(pool.asPool(), identity.tenant_id, NOW.getTime());
    const maintenance = await readMaintenance(pool.asPool(), identity.tenant_id, NOW.getTime());
    expect(pool.queries.filter((q) => /GROUP BY tool_id, action, reason|GROUP BY connector_id, event_kind/.test(q.sql))).toEqual([]);
    for (const row of audit) expect("auth_failures_7d" in row).toBe(false);
    for (const row of maintenance) expect("kinds" in row).toBe(false);
  });

  it("med tilvalg: auth-feil telt per tool.handling (kun auth-klassen), journalen fordelt på hendelsestype", async () => {
    const pool = new ScriptedPool(rulesFor());
    const audit = await readToolAudit(pool.asPool(), identity.tenant_id, NOW.getTime(), { authFailures: true });
    expect(audit.map((r) => [`${r.tool_id}.${r.action}`, r.auth_failures_7d])).toEqual([["github.read_issues", 0], ["email.read_inbox", 3]]);
    const maintenance = await readMaintenance(pool.asPool(), identity.tenant_id, NOW.getTime(), { byKind: true });
    expect(maintenance.find((r) => r.connector_id === "github")?.kinds).toEqual([
      { event_kind: "incident", events: 2, minutes: 120 }, { event_kind: "outage", events: 1, minutes: 30 }, { event_kind: "api_change", events: 1, minutes: 100 }
    ]);
    // en rad uten hendelser i fordelingen får en tom liste (ikke `undefined`): spørringen ble kjørt
    const noKinds = await readMaintenance(new ScriptedPool(rulesFor({ kinds: [] })).asPool(), identity.tenant_id, NOW.getTime(), { byKind: true });
    expect(noKinds.every((r) => Array.isArray(r.kinds) && r.kinds.length === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// C. Flagget
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("flagget JARVIS_CONNECTOR_DEBT_SECTION: kun eksakt `on` slår seksjonen på (gjennom produksjonskoblingen `registerControlCenters`)", () => {
  async function sectionsFor(env: Record<string, string | undefined>): Promise<string[]> {
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    registerControlCenters(registry, { pool: new ScriptedPool(rulesFor()).asPool(), env, toolGateway: gatewayStub, ownerControls: ownerControlsStub });
    const r = (await registry.report("integration", identity)) as ControlCenterReport;
    return r.sections.map((s) => s.id);
  }

  it("`on` gir syv seksjoner med `debt` sist", async () => {
    const ids = await sectionsFor({ [CONNECTOR_DEBT_SECTION_FLAG]: "on" });
    expect(ids.slice(-1)).toEqual(["debt"]);
    expect(ids).toHaveLength(7);
  });

  it("alt annet er AV (seks seksjoner): usatt, tomt, off, ON, true, 1, yes, mellomrom rundt", async () => {
    for (const value of [undefined, "", "off", "ON", "On", "true", "1", "yes", " on", "on "]) {
      const ids = await sectionsFor({ [CONNECTOR_DEBT_SECTION_FLAG]: value });
      expect(ids, `verdi ${JSON.stringify(value)}`).toEqual(SIX);
    }
  });

  it("flagget er `JARVIS_CONNECTOR_DEBT_SECTION` og er IKKE et av de pinnede kontrollsenter-/funksjonsflaggene (de er låst av egne tester)", () => {
    expect(CONNECTOR_DEBT_SECTION_FLAG).toBe("JARVIS_CONNECTOR_DEBT_SECTION");
    expect(Object.values(CONTROL_CENTER_FLAGS)).not.toContain(CONNECTOR_DEBT_SECTION_FLAG);
    expect(Object.values(CONTROL_FEATURE_FLAGS)).not.toContain(CONNECTOR_DEBT_SECTION_FLAG);
  });
});

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene i filhodene. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git" || name === "test") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (name.endsWith(".ts") || name.endsWith(".mjs")) out.push(path);
  }
  return out;
}

describe("flagget når containeren, og leses kun der det skal", () => {
  const FLAG = "JARVIS_CONNECTOR_DEBT_SECTION";

  it("står i api sitt manifest (og kun der), compose har nøyaktig én videresendingslinje (tom standard = AV), `.env.example` har det AV, og det er ikke en hemmelighet", () => {
    expect(SERVICE_ENV.api).toContain(FLAG);
    for (const service of ["worker", "voice", "browser", "migrate"] as const) expect(SERVICE_ENV[service], service).not.toContain(FLAG);
    const compose = raw("infra/local/docker-compose.yml").split("\n").filter((l) => l.trim().startsWith(`${FLAG}:`));
    expect(compose).toHaveLength(1);
    expect(compose[0]!.trim()).toBe(`${FLAG}: "\${${FLAG}:-}"`);
    const example = raw(".env.example").split("\n").filter((l) => l.includes(FLAG));
    expect(example.length).toBeGreaterThan(0);
    for (const line of example) expect(line, line).not.toMatch(new RegExp(`^${FLAG}=\\S`));
    expect(raw(".env.example")).toContain(`# ${FLAG}=off`);
    expect(NEVER_IN_RUNTIME).not.toContain(FLAG);
  });

  it("den bokstavelige miljøvariabelen finnes i KODE kun i integration.ts, og konstanten brukes kun av integration.ts og register.ts (ingen annen fil leser flagget)", () => {
    const sources = [...walk(join(ROOT, "apps")), ...walk(join(ROOT, "modules")), ...walk(join(ROOT, "packages"))];
    expect(sources.filter((f) => code(readFileSync(f, "utf8")).includes(FLAG)).map((f) => f.slice(ROOT.length)).sort()).toEqual(["apps/api/src/control-center/integration.ts"]);
    expect(sources.filter((f) => code(readFileSync(f, "utf8")).includes("CONNECTOR_DEBT_SECTION_FLAG")).map((f) => f.slice(ROOT.length)).sort())
      .toEqual(["apps/api/src/control-center/integration.ts", "apps/api/src/control-center/register.ts"]);
  });

  it("`main.ts`, `worker-main.ts` og `server.ts` er urørt av gjeldsseksjonen (flagget går KUN gjennom `registerControlCenters` med miljøet `main.ts` allerede gir)", () => {
    for (const file of ["apps/api/src/main.ts", "apps/api/src/worker-main.ts", "apps/api/src/server.ts"]) {
      const text = code(raw(file));
      expect(text, file).not.toMatch(/debtSection|CONNECTOR_DEBT|connector-sdk|connectorDebt/);
    }
    expect(code(raw("apps/api/src/control-center/register.ts"))).toMatch(/flagOn\(wiring\.env, CONNECTOR_DEBT_SECTION_FLAG\)/);
  });

  /**
   * Siste ledd i kjeden (prosessmiljøet -> `registerControlCenters`) kan ikke prøves her uten å starte hele API-prosessen mot en ekte database (for tungt og for tregt til en vanlig test), så den festes som kildetekst: `main.ts` kaller
   * `registerControlCenters` nøyaktig én gang og gir den det EKTE prosessmiljøet. Et tomt eller utelatt `env` ville stille latt flagget stå AV i drift uten at noen test merket det. En ekte oppstart med flagget PÅ og AV er ikke en del av CI (NOT VERIFIED).
   */
  it("`main.ts` gir `registerControlCenters` det ekte prosessmiljøet (`env: process.env`), og kaller det nøyaktig én gang", () => {
    const main = code(raw("apps/api/src/main.ts"));
    expect(main.match(/registerControlCenters\(/g)).toHaveLength(1);
    expect(main.match(/registerControlCenters\(controlCenters, \{\s*pool, env: process\.env,/g)).toHaveLength(1);
  });

  it("api bruker KUN SDK-ets hovedinngang (aldri `/testing`: fake-harness, kontraktskitt og bro), og SDK står som en vanlig (ikke dev-) avhengighet", () => {
    for (const file of walk(join(ROOT, "apps/api/src"))) expect(code(readFileSync(file, "utf8")), file).not.toMatch(/@jarvis\/connector-sdk\/testing/);
    const pkg = JSON.parse(raw("apps/api/package.json")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(pkg.dependencies?.["@jarvis/connector-sdk"]).toBe("workspace:*");
    expect(pkg.devDependencies?.["@jarvis/connector-sdk"]).toBeUndefined();
  });
});
