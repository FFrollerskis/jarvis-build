import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { DEBT_EVENT_KINDS } from "@jarvis/connector-sdk";
import { PgApprovalStore } from "@jarvis/core";
import { ControlCenterRegistry, ExecutiveService, ExecutiveTransport, executiveToolDefinitions, type ControlCenterReport } from "@jarvis/executive";
import { InMemoryDeviceRegistry, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { CONNECTOR_REGISTRY, ToolGateway, type SecretProvider, type ToolGatewayOptions } from "@jarvis/tool-gateway";
import { servedByCloudModel } from "../src/cloud-tool-screen.ts";
import { AUTH_FAILURE_GROUP_LIMIT, CONNECTOR_DEBT_SECTION_FLAG, createIntegrationCenter, readMaintenance, readToolAudit } from "../src/control-center/integration.ts";
import { createControlCenterRegistry, registerControlCenters } from "../src/control-center/register.ts";
import { controlCentersWithTools } from "../src/control-center/shared.ts";
import { FINANCE_EXECUTION_LOCK } from "../src/restricted-context-guard.ts";
import { productionToolDefinitions } from "./support/production-tools.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-I2a: connector-gjeld i Integrasjonssenteret mot EKTE Postgres som EKTE app-rolle (jarvis_app, RLS gjelder), og gjennom EKTE ToolGateway + PolicyGateway + produksjonskoblingen `registerControlCenters`. Beviser at:
 *  - de to nye lesingene (auth-feil gruppert per årsak, journalen gruppert per hendelsestype) kjører med rollens faktiske GRANT-er, respekterer vinduene (7 og 30 døgn, inkl. kantene) og RLS (org A ser aldri org B);
 *  - `DEBT_EVENT_KINDS` i SDK-et er NØYAKTIG hendelsestypene CHECK-regelen i migrasjon 077 tillater (driften fanges av en test, ikke av en tom tabell);
 *  - hele senteret: AV = seks seksjoner, PÅ = syv med `debt` sist og de seks første IDENTISKE; tall fra journalen og revisjonssporet, kun egen org, og ingen `recorded_by`, årsak eller canary i seksjonen;
 *  - for mange feilgrupper gir ukjent (ikke en delvis telling); senteret skriver ingenting;
 *  - FLYTEN: `executive.get_control_center {center: "integration"}` gir eieren syv seksjoner med flagget PÅ og seks uten, nekter alle andre FØR noe bygges, og holder senteret (dermed `debt` også) tilbake fra en skymodell når begrenset-vakten er på.
 */
let db: H0Db;
const TENANT_A = "tenant-dc-a";
const TENANT_B = "tenant-dc-b";
const TENANT_C = "tenant-dc-c";
const TENANT_D = "tenant-dc-d";
const TENANT_E = "tenant-dc-e";
const OWNER = "person-dc-a";
const PERSON_B = "person-dc-b";
const PERSON_C = "person-dc-c";
const PERSON_D = "person-dc-d";
const PERSON_E = "person-dc-e";
const MEMBER = "person-dc-member";
/** Syntetisk canary satt sammen ved kjøring (aldri en leverandørformet nøkkel): den står i rader seksjonen LESER, og skal aldri nå rapporten. */
const CANARY = ["canary", "dc", "7f3a9c1e"].join("-");
const NOW = new Date();
const H = 3_600_000;
const D = 24 * H;
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const idFor = (person: string, tenant: string, extra: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: "personal", session_id: `s-${person}`, device_id: "dev", channel: "web", auth_strength: "signed", ...extra
});
const idA = idFor(OWNER, TENANT_A);
const idB = idFor(PERSON_B, TENANT_B);
const idC = idFor(PERSON_C, TENANT_C);
const idE = idFor(PERSON_E, TENANT_E);
const authority = { owner_person_id: OWNER, owner_tenants: [TENANT_A] };
const secrets: SecretProvider = { name: "test", async get() { return "test-token"; } };
const defs = productionToolDefinitions();
const allRefs = new Set(CONNECTOR_REGISTRY.flatMap((c) => c.credential_refs));
const SIX = ["live", "configured_other", "not_configured", "maintenance", "jobs", "backlog"];

async function audit(tenant: string, person: string, type: string, tool: string, action: string, at: Date, reason: string | null = null): Promise<void> {
  await db.adminPool.query(
    "INSERT INTO audit_events (tenant_id, person_id, type, decision, reason, tool_id, action, at) VALUES ($1,$2,$3,'ALLOW',$4,$5,$6,$7)",
    [tenant, person, type, reason, tool, action, at]
  );
}
async function maintenance(tenant: string, person: string, connector: string, kind: string, minutes: number, at: Date): Promise<void> {
  await db.adminPool.query(
    "INSERT INTO connector_maintenance_log (tenant_id, connector_id, event_kind, minutes, reason, occurred_at, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [tenant, connector, kind, minutes, `notat ${CANARY}`, at, person]
  );
}

beforeAll(async () => {
  db = await startH0Db("dc");
  const admin = db.adminPool;
  await seedTenants(admin, [{ tenant_id: TENANT_A, person_id: OWNER }, { tenant_id: TENANT_B, person_id: PERSON_B }, { tenant_id: TENANT_C, person_id: PERSON_C }, { tenant_id: TENANT_D, person_id: PERSON_D }, { tenant_id: TENANT_E, person_id: PERSON_E }]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [MEMBER]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [MEMBER, TENANT_A]);

  // --- Org A: revisjonssporet. Gmail (verktøyet `email`): tre auth-feil siste 7 døgn (to likelydende + en 403), en 500 (nettverk, IKKE auth) og en gammel auth-feil UTENFOR vinduet.
  await audit(TENANT_A, OWNER, "tool.executed", "email", "read_inbox", ago(10 * H));
  await audit(TENANT_A, OWNER, "tool.failed", "email", "read_inbox", ago(2 * H), `gmail_http_401 Bearer ${CANARY}`);
  await audit(TENANT_A, OWNER, "tool.failed", "email", "read_inbox", ago(3 * H), `gmail_http_401 Bearer ${CANARY}`);
  await audit(TENANT_A, OWNER, "tool.failed", "email", "read_inbox", ago(4 * H), "gmail_http_403 forbidden");
  await audit(TENANT_A, OWNER, "tool.failed", "email", "read_inbox", ago(5 * H), "gmail_http_500 upstream");
  await audit(TENANT_A, OWNER, "tool.failed", "email", "read_inbox", ago(10 * D), "gmail_http_401 expired");
  await audit(TENANT_A, OWNER, "tool.executed", "github", "read_issues", ago(2 * H));
  await audit(TENANT_A, OWNER, "tool.failed", "github", "read_issues", ago(1 * H), "github_http_404");
  await audit(TENANT_A, OWNER, "tool.denied", "github", "read_issues", ago(1 * H), "connector_frozen");
  // Nektet av tilkoblingsporten (MC6a: den ene klientkoden `connection_unavailable`) er et avslag, ikke en leverandørfeil: teller aldri som auth-feil (Gmail står fortsatt på nøyaktig tre).
  await audit(TENANT_A, OWNER, "tool.denied", "email", "read_inbox", ago(1 * H), "connection_unavailable");
  // --- Org A: vedlikeholdsjournalen. GitHub: 2 hendelser + 1 utfall + 1 API-endring + 1 oppgradering på kanten (29 d: med) og en på 31 d (UTENFOR). `email` og `gmail` er samme connector. `legacy-tool` finnes ikke i registeret.
  await maintenance(TENANT_A, OWNER, "github", "incident", 60, ago(5 * D));
  await maintenance(TENANT_A, OWNER, "github", "incident", 60, ago(6 * D));
  await maintenance(TENANT_A, OWNER, "github", "outage", 30, ago(7 * D));
  await maintenance(TENANT_A, OWNER, "github", "api_change", 100, ago(1 * D));
  await maintenance(TENANT_A, OWNER, "github", "upgrade", 25, ago(29 * D));
  await maintenance(TENANT_A, OWNER, "github", "manual_fix", 500, ago(31 * D));
  await maintenance(TENANT_A, OWNER, "email", "credential_rotation", 20, ago(2 * D));
  await maintenance(TENANT_A, OWNER, "gmail", "manual_fix", 40, ago(3 * D));
  await maintenance(TENANT_A, OWNER, "legacy-tool", "manual_fix", 15, ago(4 * D));
  // --- Org B: egne rader med de SAMME connector-id-ene (en tallverdi som aldri kan forveksles med A sine).
  await audit(TENANT_B, PERSON_B, "tool.executed", "github", "read_issues", ago(1 * H));
  await audit(TENANT_B, PERSON_B, "tool.executed", "github", "read_issues", ago(3 * H));
  await audit(TENANT_B, PERSON_B, "tool.failed", "email", "read_inbox", ago(2 * H), "gmail_http_401 unauthorized");
  await maintenance(TENANT_B, PERSON_B, "github", "outage", 960, ago(5 * D));
  // --- Org C: FOR MANGE ulike feilgrupper (grensen + 1), alle siste 7 døgn (tallet i årsaken er byttet ut med bokstaver, så ingen årsak ligner en statuskode).
  await admin.query(
    `INSERT INTO audit_events (tenant_id, person_id, type, decision, reason, tool_id, action, at)
     SELECT $1, $2, 'tool.failed', 'ALLOW', 'arsak-' || translate(g::text, '0123456789', 'abcdefghij'), 'github', 'read_issues', now() - interval '1 hour'
       FROM generate_series(1, $3::int) AS g`,
    [TENANT_C, PERSON_C, AUTH_FAILURE_GROUP_LIMIT + 1]
  );
  // --- Org D: ett vellykket kall, én feil som IKKE er auth (404) og tre avslag (`tool.denied`) med auth-lignende årsakskoder. Et avslag er ikke en leverandørfeil og skal aldri telle som en auth-feil.
  await audit(TENANT_D, PERSON_D, "tool.executed", "github", "read_issues", ago(2 * H));
  await audit(TENANT_D, PERSON_D, "tool.failed", "github", "read_issues", ago(1 * H), "github_http_404");
  for (const reason of ["owner_auth_required", "step_up_auth_required", "unauthorized_identity"]) await audit(TENANT_D, PERSON_D, "tool.denied", "github", "read_issues", ago(1 * H), reason);
  // --- Org E: journal på to connectorer som ikke er bygget (`apple_music`: to hendelser, og en gammel utenfor vinduet; `homekit`: én), ett ukjent navn og én bygd connector (GitHub, 60 min = nøyaktig 1 time).
  await maintenance(TENANT_E, PERSON_E, "github", "manual_fix", 60, ago(2 * D));
  await maintenance(TENANT_E, PERSON_E, "apple_music", "manual_fix", 50, ago(3 * D));
  await maintenance(TENANT_E, PERSON_E, "apple_music", "incident", 25, ago(4 * D));
  await maintenance(TENANT_E, PERSON_E, "apple_music", "manual_fix", 999, ago(31 * D));
  await maintenance(TENANT_E, PERSON_E, "homekit", "upgrade", 20, ago(5 * D));
  await maintenance(TENANT_E, PERSON_E, "legacy-tool", "manual_fix", 10, ago(6 * D));
  // --- Synk: tre fullførte daglige jobber (Gmail leser alle tre) for 5 timer siden.
  await admin.query("INSERT INTO scheduler_state (job_name, run_date, claimed_by, completed_at) VALUES ('business-events-sync', current_date, 'test', $1), ('conversation-graph-sync', current_date, 'test', $1), ('support-inbox-sync', current_date, 'test', $1)", [ago(5 * H)]);
}, 240_000);

afterAll(async () => { await db?.stop(); }, 120_000);

const byId = <T extends { id: string }>(list: T[], id: string): T => {
  const found = list.find((x) => x.id === id);
  if (!found) throw new Error(`mangler ${id}`);
  return found;
};
const center = (debtSection: boolean) => createIntegrationCenter({
  pool: db.appPool,
  toolGateway: { secretPresence: async (ref: string) => allRefs.has(ref), health: new Map(), list: () => defs, get: (t: string, a: string) => defs.find((d) => d.tool_id === t && d.action === a) } as never,
  ownerControls: { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] },
  ...(debtSection ? { debtSection: true as const } : {})
});
async function report(identity: IdentityContext, debtSection: boolean): Promise<ControlCenterReport> {
  const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
  registry.register(center(debtSection));
  return (await registry.report("integration", identity)) as ControlCenterReport;
}
const debtOf = (r: ControlCenterReport) => byId(r.sections, "debt");

describe("lesespørringene som app-rolle (ekte SQL, ekte GRANT-er, RLS, vinduer)", () => {
  it("uten tilvalg er leserne uendret fra H0: ingen `auth_failures_7d`, ingen `kinds`", async () => {
    const audit = await readToolAudit(db.appPool, TENANT_A, NOW.getTime());
    const maint = await readMaintenance(db.appPool, TENANT_A, NOW.getTime());
    expect(audit.length).toBeGreaterThan(0);
    for (const row of audit) expect("auth_failures_7d" in row).toBe(false);
    for (const row of maint) expect("kinds" in row).toBe(false);
  });

  it("auth-feil: kun siste 7 døgn, kun auth-klassen (401/403 teller, 500 og 404 teller ikke, en gammel 401 teller ikke), summert på tvers av ulike årsaker for samme handling", async () => {
    const rows = await readToolAudit(db.appPool, TENANT_A, NOW.getTime(), { authFailures: true });
    const mail = rows.find((r) => r.tool_id === "email" && r.action === "read_inbox")!;
    const gh = rows.find((r) => r.tool_id === "github" && r.action === "read_issues")!;
    expect(mail.auth_failures_7d).toBe(3);
    expect(gh.auth_failures_7d).toBe(0);
    for (const row of rows) expect(typeof row.auth_failures_7d, `${row.tool_id}.${row.action}`).toBe("number");
    // denied er ikke en feil, og årsakene (med canary) forlater aldri leseren
    expect(JSON.stringify(rows)).not.toContain(CANARY);
    // H0-feltene er uendret med tilvalget på (siste feil er 401-en for 2 timer siden: kategorien følger den siste, ikke tellingen)
    expect(mail).toMatchObject({ ok_24h: 1, fail_24h: 4, fail_category: "auth" });
    expect(rows.map(({ auth_failures_7d: _n, ...base }) => base)).toEqual(await readToolAudit(db.appPool, TENANT_A, NOW.getTime()));
  });

  it("auth-feil: org B ser kun sin egen ene 401 - A sine tre er usynlige - og en tenant uten rader gir ingenting", async () => {
    const b = await readToolAudit(db.appPool, TENANT_B, NOW.getTime(), { authFailures: true });
    expect(b.find((r) => r.tool_id === "email")?.auth_failures_7d).toBe(1);
    expect(b.find((r) => r.tool_id === "github")?.auth_failures_7d).toBe(0);
    expect(await readToolAudit(db.appPool, "tenant-finnes-ikke", NOW.getTime(), { authFailures: true })).toEqual([]);
  });

  it("auth-feil: grensen er `AUTH_FAILURE_GROUP_LIMIT` ulike grupper - org C har grensen + 1, og INGEN rad får en telling (aldri en delvis)", async () => {
    const c = await readToolAudit(db.appPool, TENANT_C, NOW.getTime(), { authFailures: true });
    expect(c.length).toBeGreaterThan(0);
    for (const row of c) expect("auth_failures_7d" in row).toBe(false);
    // uten tilvalg er C uendret (H0 teller ikke grupper)
    expect((await readToolAudit(db.appPool, TENANT_C, NOW.getTime())).length).toBe(c.length);
    const groups = await db.adminPool.query("SELECT count(DISTINCT reason)::int AS n FROM audit_events WHERE tenant_id = $1", [TENANT_C]);
    expect((groups.rows[0] as { n: number }).n).toBe(AUTH_FAILURE_GROUP_LIMIT + 1);
  });

  it("journalen per hendelsestype: A sin GitHub har fire typer i vinduet (kanten 29 d er med, 31 d er ute), og totalene per connector er summen av typene", async () => {
    const rows = await readMaintenance(db.appPool, TENANT_A, NOW.getTime(), { byKind: true });
    const sorted = (id: string) => [...(rows.find((r) => r.connector_id === id)?.kinds ?? [])].sort((a, b) => a.event_kind.localeCompare(b.event_kind));
    expect(sorted("github")).toEqual([
      { event_kind: "api_change", events: 1, minutes: 100 }, { event_kind: "incident", events: 2, minutes: 120 }, { event_kind: "outage", events: 1, minutes: 30 }, { event_kind: "upgrade", events: 1, minutes: 25 }
    ]);
    expect(sorted("email")).toEqual([{ event_kind: "credential_rotation", events: 1, minutes: 20 }]);
    expect(sorted("gmail")).toEqual([{ event_kind: "manual_fix", events: 1, minutes: 40 }]);
    expect(sorted("legacy-tool")).toEqual([{ event_kind: "manual_fix", events: 1, minutes: 15 }]);
    for (const row of rows) {
      expect(row.kinds, row.connector_id).toBeDefined();
      expect(row.kinds!.reduce((a, k) => a + k.events, 0), `${row.connector_id}: hendelser`).toBe(row.events);
      expect(row.kinds!.reduce((a, k) => a + k.minutes, 0), `${row.connector_id}: minutter`).toBe(row.minutes);
    }
    // H0-feltene er uendret med tilvalget på (GitHub: 5 hendelser, 275 min; 500-minuttersraden på 31 d er IKKE med)
    expect(rows.find((r) => r.connector_id === "github")).toMatchObject({ events: 5, minutes: 275, last_kind: "api_change", last_by: OWNER });
    const plain = await readMaintenance(db.appPool, TENANT_A, NOW.getTime());
    expect(rows.map(({ kinds: _kinds, ...base }) => base)).toEqual(plain);
  });

  it("journalen per hendelsestype: B ser kun sin egen utfallsrad (960 min), aldri A sine typer eller connectorer", async () => {
    const rows = await readMaintenance(db.appPool, TENANT_B, NOW.getTime(), { byKind: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ connector_id: "github", events: 1, minutes: 960, kinds: [{ event_kind: "outage", events: 1, minutes: 960 }] });
  });

  it("RLS: en klient uten tenant-kontekst ser INGENTING av de to nye grupperingene (selv uten tenant-filter i spørringen)", async () => {
    const client: pg.PoolClient = await db.appPool.connect();
    try {
      const kinds = await client.query("SELECT connector_id, event_kind, count(*)::int AS n FROM connector_maintenance_log GROUP BY connector_id, event_kind");
      expect(kinds.rows).toEqual([]);
      const groups = await client.query("SELECT tool_id, action, reason, count(*)::int AS n FROM audit_events WHERE type = 'tool.failed' GROUP BY tool_id, action, reason");
      expect(groups.rows).toEqual([]);
    } finally {
      client.release();
    }
  });

  it("`DEBT_EVENT_KINDS` er NØYAKTIG hendelsestypene CHECK-regelen i migrasjon 077 tillater (SDK og tabellen kan ikke drive fra hverandre)", async () => {
    const { rows } = await db.adminPool.query(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'connector_maintenance_log'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%event_kind%'"
    );
    expect(rows).toHaveLength(1);
    const allowed = [...String((rows[0] as { def: string }).def).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
    expect(allowed).toEqual([...DEBT_EVENT_KINDS].sort());
  });
});

describe("lesespørringenes eget tenant- og typefilter (administratorrollen omgår RLS, så bare spørringen selv skiller org-ene og radtypene)", () => {
  it("forutsetningen: administratorpoolen omgår RLS og ser rader fra flere org-er", async () => {
    const role = await db.adminPool.query("SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user");
    expect((role.rows[0] as { bypass: boolean }).bypass).toBe(true);
    const journal = await db.adminPool.query("SELECT count(DISTINCT tenant_id)::int AS n FROM connector_maintenance_log");
    const trail = await db.adminPool.query("SELECT count(DISTINCT tenant_id)::int AS n FROM audit_events WHERE type = 'tool.failed'");
    expect((journal.rows[0] as { n: number }).n).toBeGreaterThanOrEqual(2);
    expect((trail.rows[0] as { n: number }).n).toBeGreaterThanOrEqual(2);
  });

  it("journalen per hendelsestype: A og B får hver sine rader også uten RLS (275 min mot 960 min på GitHub), og typene summerer til totalen", async () => {
    const a = await readMaintenance(db.adminPool, TENANT_A, NOW.getTime(), { byKind: true });
    expect(a.find((r) => r.connector_id === "github")).toMatchObject({ events: 5, minutes: 275 });
    for (const row of a) {
      expect(row.kinds, row.connector_id).toBeDefined();
      expect(row.kinds!.reduce((n, k) => n + k.events, 0), `${row.connector_id}: hendelser`).toBe(row.events);
      expect(row.kinds!.reduce((n, k) => n + k.minutes, 0), `${row.connector_id}: minutter`).toBe(row.minutes);
    }
    const b = await readMaintenance(db.adminPool, TENANT_B, NOW.getTime(), { byKind: true });
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ connector_id: "github", events: 1, minutes: 960, kinds: [{ event_kind: "outage", events: 1, minutes: 960 }] });
    // samme tall gjennom app-rollen (RLS) som uten: ingen av de to veiene avhenger av den andre
    expect(a.map((r) => ({ id: r.connector_id, events: r.events, minutes: r.minutes }))).toEqual((await readMaintenance(db.appPool, TENANT_A, NOW.getTime(), { byKind: true })).map((r) => ({ id: r.connector_id, events: r.events, minutes: r.minutes })));
  });

  it("auth-feil: A og B får hver sin telling (3 mot 1) også uten RLS, og en tenant uten rader gir ingenting", async () => {
    const a = await readToolAudit(db.adminPool, TENANT_A, NOW.getTime(), { authFailures: true });
    const b = await readToolAudit(db.adminPool, TENANT_B, NOW.getTime(), { authFailures: true });
    expect(a.find((r) => r.tool_id === "email" && r.action === "read_inbox")?.auth_failures_7d).toBe(3);
    expect(b.find((r) => r.tool_id === "email" && r.action === "read_inbox")?.auth_failures_7d).toBe(1);
    expect(await readToolAudit(db.adminPool, "tenant-finnes-ikke", NOW.getTime(), { authFailures: true })).toEqual([]);
  });

  it("auth-feil: bare `tool.failed` teller - tre avslag (`tool.denied`) med auth-lignende årsakskoder gir 0, med og uten RLS", async () => {
    const denied = await db.adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'tool.denied'", [TENANT_D]);
    expect((denied.rows[0] as { n: number }).n).toBe(3);
    for (const pool of [db.adminPool, db.appPool]) {
      const rows = await readToolAudit(pool, TENANT_D, NOW.getTime(), { authFailures: true });
      expect(rows.find((r) => r.tool_id === "github" && r.action === "read_issues")).toMatchObject({ ok_24h: 1, fail_24h: 1, auth_failures_7d: 0 });
    }
  });
});

describe("hele senteret mot ekte data", () => {
  it("A, flagget PÅ: syv seksjoner med `debt` sist; GitHub og Gmail høy med tall fra journalen og revisjonssporet; `legacy-tool` er telt men ikke regnet med", async () => {
    const r = await report(idA, true);
    expect(r.sections.map((s) => s.id)).toEqual([...SIX, "debt"]);
    const debt = debtOf(r);
    const github = byId(debt.items, "github");
    expect(github.status).toBe("WARN");
    expect(github.facts).toMatchObject({
      debt_level: "high", maintenance_hours_30d: 4.6, incidents_30d: 3, api_changes_30d: 1, auth_failures_7d: 0, sync_lag_hours: null, deprecation_documented: null, review_for_retirement: false
    });
    const gmail = byId(debt.items, "gmail");
    expect(gmail.status).toBe("WARN");
    expect(gmail.facts).toMatchObject({ debt_level: "high", maintenance_hours_30d: 1, incidents_30d: 0, api_changes_30d: 0, auth_failures_7d: 3, sync_lag_hours: 5 });
    expect(debt.summary_no).toContain("1 journalhendelser (15 min) står på navn som ikke finnes i registeret og er ikke regnet med.");
    expect(debt.items[0]!.id).toBe("github"); // høyest gjeld først
    // alle bygde, konfigurerte connectorer med tom journal er lav gjeld på det som er målt - ikke ukjent
    expect(byId(debt.items, "anthropic").facts).toMatchObject({ debt_level: "low", maintenance_hours_30d: 0, auth_failures_7d: null });
  });

  it("A: seksjonen lekker aldri `recorded_by`, journalens begrunnelse, feilårsaker eller canary - mens vedlikeholdsseksjonen (H0) fortsatt viser eieren", async () => {
    const r = await report(idA, true);
    const text = JSON.stringify(debtOf(r));
    for (const forbidden of [CANARY, OWNER, "notat", "gmail_http", "forbidden", "recorded_by", "maintenance_owner", "Bearer"]) expect(text, forbidden).not.toContain(forbidden);
    expect(JSON.stringify(byId(r.sections, "maintenance"))).toContain(OWNER);
    expect(JSON.stringify(r)).not.toContain(CANARY);
  });

  it("B, flagget PÅ: kun B sine tall (960 min utfall = 16 timer, 1 hendelse, 1 auth-feil) - A sine tall og identiteter er usynlige", async () => {
    const r = await report(idB, true);
    const debt = debtOf(r);
    expect(byId(debt.items, "github").facts).toMatchObject({ debt_level: "high", maintenance_hours_30d: 16, incidents_30d: 1, api_changes_30d: 0, auth_failures_7d: 0 });
    expect(byId(debt.items, "gmail").facts).toMatchObject({ maintenance_hours_30d: 0, incidents_30d: 0, auth_failures_7d: 1 });
    const text = JSON.stringify(r);
    for (const foreign of [OWNER, CANARY, "legacy-tool"]) expect(text, foreign).not.toContain(foreign);
    expect(debt.summary_no).not.toContain("journalhendelser"); // B har ingen hendelser på ukjente navn
  });

  it("PÅ endrer INGENTING ved siden av: de seks første seksjonene og handlingene er identiske med AV-rapporten (A og B)", async () => {
    for (const identity of [idA, idB]) {
      const off = await report(identity, false);
      const on = await report(identity, true);
      expect(off.sections.map((s) => s.id), identity.tenant_id).toEqual(SIX);
      expect(on.sections.slice(0, 6), identity.tenant_id).toEqual(off.sections);
      expect(on.actions, identity.tenant_id).toEqual(off.actions);
    }
  });

  it("C (for mange feilgrupper): auth-feil er ikke talt for noen connector, seksjonen er UKJENT og sier hvorfor - aldri lav gjeld av en delvis telling", async () => {
    const r = await report(idC, true);
    const debt = debtOf(r);
    expect(debt.status).toBe("UNKNOWN");
    expect(debt.summary_no).toContain(`auth-feil (over ${AUTH_FAILURE_GROUP_LIMIT} ulike feilgrupper i revisjonssporet - ikke talt)`);
    for (const item of debt.items.filter((i) => i.id === "github")) expect(item.facts).toMatchObject({ auth_failures_7d: null });
  });

  it("senteret skriver ingenting: radtallet i alle berørte tabeller er uendret etter bygging med flagget PÅ", async () => {
    const count = async (): Promise<Record<string, number>> => {
      const out: Record<string, number> = {};
      for (const t of ["audit_events", "cost_events", "connector_maintenance_log", "scheduler_state", "owner_control_state", "tool_executions"]) {
        out[t] = Number(((await db.adminPool.query(`SELECT count(*) AS n FROM ${t}`)).rows[0] as { n: string }).n);
      }
      return out;
    };
    const before = await count();
    await report(idA, true);
    await report(idB, true);
    await report(idC, true);
    await report(idE, true);
    expect(await count()).toEqual(before);
  });
});

describe("journal på connectorer som ikke er bygget (backlog), mot ekte data", () => {
  it("E: vedlikeholdsseksjonen viser dem, gjeldsseksjonen teller dem som egen post uten å vurdere dem, og tallene går opp (vinduet er det samme)", async () => {
    const r = await report(idE, true);
    const maint = byId(r.sections, "maintenance");
    // vedlikeholdsseksjonen (H0): 75 min / 2 hendelser på apple_music (rad utenfor 30 døgn er ikke med), 20 min / 1 på homekit, 60 min / 1 på github, 10 min / 1 på ukjent navn
    expect(byId(maint.items, "apple_music").facts).toMatchObject({ minutes_30d: 75, events_30d: 2 });
    expect(byId(maint.items, "homekit").facts).toMatchObject({ minutes_30d: 20, events_30d: 1 });
    expect(byId(maint.items, "github").facts).toMatchObject({ minutes_30d: 60, events_30d: 1 });
    expect(byId(maint.items, "_unmatched").facts).toMatchObject({ minutes_30d: 10, events_30d: 1 });
    expect(maint.summary_no).toContain(`${75 + 20 + 60 + 10} min totalt`);
    const debt = debtOf(r);
    expect(debt.summary_no).toContain("3 journalhendelser (95 min) står på connectorer som ikke er bygget (backlog) og er ikke regnet med.");
    expect(debt.summary_no).toContain("1 journalhendelser (10 min) står på navn som ikke finnes i registeret og er ikke regnet med.");
    // ingen rad for en connector som ikke er bygget; GitHub er vurdert med sin ene time
    expect(debt.items.map((i) => i.id)).not.toContain("apple_music");
    expect(debt.items.map((i) => i.id)).not.toContain("homekit");
    expect(byId(debt.items, "github").facts).toMatchObject({ maintenance_hours_30d: 1 });
    // summen på siden: vurderte connectorers timer (her nøyaktige) + ikke bygget + ukjent navn = alt vedlikeholdsseksjonen viser
    const minutesIn = (re: RegExp): number => Number(re.exec(debt.summary_no)?.[1] ?? Number.NaN);
    const notBuilt = minutesIn(/\d+ journalhendelser \((\d+) min\) står på connectorer som ikke er bygget/);
    const unmatched = minutesIn(/\d+ journalhendelser \((\d+) min\) står på navn som ikke finnes/);
    const assessed = debt.items.reduce((a, i) => a + Number(i.facts?.["maintenance_hours_30d"] ?? 0) * 60, 0);
    const shown = maint.items.reduce((a, i) => a + Number(i.facts?.["minutes_30d"] ?? 0), 0);
    expect(Math.round(assessed) + notBuilt + unmatched).toBe(shown);
  });

  it("A, B og C har ingen journal på connectorer som ikke er bygget og får ingen slik post, og E sin rapport nevner verken A sin eier eller canary", async () => {
    for (const identity of [idA, idB, idC]) expect(debtOf(await report(identity, true)).summary_no, identity.tenant_id).not.toContain("ikke er bygget");
    const text = JSON.stringify(await report(idE, true));
    for (const foreign of [OWNER, CANARY]) expect(text, foreign).not.toContain(foreign);
  });

  it("flagget AV: ingen gjeldsseksjon og ingen post om connectorer som ikke er bygget, og de seks første seksjonene er de samme som med flagget PÅ", async () => {
    const off = await report(idE, false);
    const on = await report(idE, true);
    expect(off.sections.map((s) => s.id)).toEqual(SIX);
    expect(on.sections.slice(0, 6)).toEqual(off.sections);
    expect(JSON.stringify(off)).not.toContain("ikke er bygget (backlog) og er ikke regnet med");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// FLYTEN: ekte ToolGateway + PolicyGateway + produksjonskoblingen + `executive.get_control_center`
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
const CLOUD = { provider: "anthropic", model: "claude-test" };
const LOCAL = { provider: "gemma_local", model: "gemma-local" };
let killSwitch: KillSwitch;
let ownerControls: OwnerControls;
let policy: PolicyGateway;

/** Samme kobling som `main.ts`: verktøyene fra produksjonsdefinisjonene, kontrollsentrene via `registerControlCenters` med miljøet, og executive-verktøyene bak én tjeneste. `options` = begrenset-vakten (`financeExecutionLock`). */
function wire(env: Record<string, string | undefined>, options: ToolGatewayOptions = {}): ToolGateway {
  const g = new ToolGateway(db.appPool, policy, secrets, undefined, undefined, options);
  for (const def of defs.filter((d) => d.tool_id !== "executive")) g.register(def);
  const registry = createControlCenterRegistry({ authority });
  registerControlCenters(registry, { pool: db.appPool, env, toolGateway: g, ownerControls });
  const service = new ExecutiveService(g, { controlCenters: registry, servedLocally: (model) => !servedByCloudModel({ provider: model.provider }) });
  for (const tool of executiveToolDefinitions(new ExecutiveTransport(service), { controlCenters: controlCentersWithTools(env, registry) })) g.register(tool);
  return g;
}
const get = (g: ToolGateway, identity: IdentityContext, parameters: Record<string, string> = { center: "integration" }, servingModel?: { provider: string; model: string }) =>
  g.execute({ identity, tool_id: "executive", action: "get_control_center", parameters, ...(servingModel ? { servingModel } : {}) });
type CenterData = { found: boolean; withheld?: boolean; center?: string; summary_no: string; report?: ControlCenterReport };
const data = (r: Awaited<ReturnType<typeof get>>): CenterData => (r as unknown as { data: CenterData }).data;
const ON = { [CONNECTOR_DEBT_SECTION_FLAG]: "on" };

describe("flyten: executive.get_control_center {center: integration} gjennom ekte gateway-er", () => {
  let gatewayOn: ToolGateway;
  let gatewayOff: ToolGateway;
  let gatewayGuarded: ToolGateway;

  beforeAll(async () => {
    killSwitch = new KillSwitch(db.appPool, { owner_person_id: OWNER });
    await killSwitch.restore();
    ownerControls = new OwnerControls(killSwitch, db.appPool, { owner_person_id: OWNER });
    await ownerControls.restore();
    policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.appPool), killSwitch, authority });
    gatewayOn = wire(ON);
    gatewayOff = wire({});
    gatewayGuarded = wire(ON, { financeExecutionLock: FINANCE_EXECUTION_LOCK });
  }, 120_000);

  it("flagget PÅ: eieren (suveren, signert enhetsøkt) får syv seksjoner med `debt` sist, med A sine tall fra databasen", async () => {
    const r = await get(gatewayOn, idA);
    expect(r.ok).toBe(true);
    const d = data(r);
    expect(d.found).toBe(true);
    expect(d.report?.center).toBe("integration");
    expect(d.report?.sections.map((s) => s.id)).toEqual([...SIX, "debt"]);
    const github = byId(byId(d.report!.sections, "debt").items, "github");
    expect(github.facts).toMatchObject({ debt_level: "high", incidents_30d: 3, api_changes_30d: 1 });
    expect(JSON.stringify(d)).not.toContain(CANARY);
    expect(JSON.stringify(d)).not.toContain("person-dc-b");
  });

  it("flagget AV (miljøet uten flagget): nøyaktig seks seksjoner - samme gateway-kode, samme eier, ingen `debt`", async () => {
    const d = data(await get(gatewayOff, idA));
    expect(d.report?.sections.map((s) => s.id)).toEqual(SIX);
    expect(JSON.stringify(d)).not.toContain("debt");
  });

  it("PÅ og AV er identiske i de seks H0-seksjonene gjennom hele gateway-kjeden (bortsett fra måletidspunktet, som er klokken i det to bygginger kjørte)", async () => {
    const on = data(await get(gatewayOn, idA)).report!;
    const off = data(await get(gatewayOff, idA)).report!;
    const withoutClock = (sections: ControlCenterReport["sections"]): unknown => JSON.parse(JSON.stringify(sections), (key, value: unknown) => (key === "observed_at" ? undefined : value));
    expect(withoutClock(on.sections.slice(0, 6))).toEqual(withoutClock(off.sections));
    expect(on.actions).toEqual(off.actions);
  });

  it("alle andre nektes av verktøyets port FØR noe bygges: medlem, delegat, eierens person i en annen org, annen orgs eier - og ingen av dem får et eneste gjeldstall", async () => {
    const cases: ReadonlyArray<readonly [string, IdentityContext]> = [
      ["medlem i eierens tenant", idFor(MEMBER, TENANT_A)],
      ["delegat", idFor(OWNER, TENANT_A, { delegation_id: "deleg-1" })],
      ["eierens person i org B", idFor(OWNER, TENANT_B)],
      ["org B sin egen eier", idB]
    ];
    for (const [label, identity] of cases) {
      const r = await get(gatewayOn, identity);
      expect(r, label).toEqual({ ok: false, reason: "control_center_owner_only" });
    }
    const passive = await get(gatewayOn, idFor(OWNER, TENANT_A, { channel: "voice", auth_strength: "passive" }));
    expect(passive).toEqual({ ok: false, reason: "control_center_requires_signed_device_session" });
  });

  it("begrenset-vakten PÅ: en skymodell får senteret (og dermed `debt`) HOLDT TILBAKE uten tall eller connector-id-er; en lokal modell og siden får alt", async () => {
    const cloud = data(await get(gatewayGuarded, idA, { center: "integration" }, CLOUD));
    expect(cloud).toMatchObject({ found: true, withheld: true, center: "integration" });
    expect(cloud.report).toBeUndefined();
    for (const marker of ["debt", "github", "gmail", "incidents_30d", "maintenance_hours_30d", "auth_failures_7d"]) expect(JSON.stringify(cloud), marker).not.toContain(marker);
    const local = data(await get(gatewayGuarded, idA, { center: "integration" }, LOCAL));
    expect(local.report?.sections.map((s) => s.id)).toEqual([...SIX, "debt"]);
    const page = data(await get(gatewayGuarded, idA));
    expect(page.report?.sections.map((s) => s.id)).toEqual([...SIX, "debt"]);
  });

  it("begrenset-vakten AV: `debt` følger samme regel som resten av senteret (uendret fra H0) - senteret holdes ikke tilbake, så seksjonen står der også", async () => {
    const cloud = data(await get(gatewayOn, idA, { center: "integration" }, CLOUD));
    expect(cloud.withheld).toBeUndefined();
    expect(cloud.report?.sections.map((s) => s.id)).toEqual([...SIX, "debt"]);
  });

  it("kill switch aktiv: policyen nekter lesingen av senteret med `debt` (senteret står ikke på selvgjenopprettingslisten), og etter oppheving virker den igjen", async () => {
    await killSwitch.activateDurable("wpi2a-test", OWNER);
    try {
      const r = await get(gatewayOn, idA);
      expect(r.ok).toBe(false);
      expect(String((r as { reason?: string }).reason)).toContain("kill_switch");
    } finally {
      await killSwitch.deactivateDurable(OWNER);
    }
    expect((await get(gatewayOn, idA)).ok).toBe(true);
  });
});
