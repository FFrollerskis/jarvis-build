import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CONNECTION_AUDIT_TYPES, CONNECTION_CLIENT_DENIAL_REASON, CONNECTION_DENIAL_CODES, CONNECTION_EVENT_REASONS, CONNECTION_EVENT_TYPES, CONNECTION_SIGNAL_KINDS, CONNECTION_STATUSES, CONNECTION_STOPPING_DENIAL_CODES, CONNECTION_TRANSITIONS, MC_CONNECTIONS_ENV,
  PROVIDER_GATED_FUNCTIONS, PROVIDER_VERIFICATION_RERUN_REASONS, PROVIDER_VERIFICATION_STATUSES, connectionsConfigProblems
} from "@jarvis/contracts";
import {
  CONNECTION_CANDIDATES_MAX, ConnectionInvalidationPoller, ConnectionInvalidator, DEFAULT_CONNECTION_GATE_DEDUPE_MAX_KEYS, DEFAULT_CONNECTION_GATE_DEDUPE_WINDOW_MS, DEFAULT_CONNECTION_GATE_TIMEOUT_MS, DEFAULT_INVALIDATION_SINK_TIMEOUT_MS,
  DEFAULT_SWEEP_BATCH_SIZE, DEFAULT_SWEEP_LIMIT, EV17_CONNECTION_MAX_ROWS, MAX_POLL_PAGES_PER_TENANT, POLL_FAILURE_LAG_CAP_MS, scanForSecrets
} from "@jarvis/core";
import { ACTOR, ConnectionsKit } from "../../../modules/core/test/support/connections-db.ts";
import { testCatalog } from "../../../modules/core/test/support/connections-fakes.ts";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { CONNECTIONS_COMMANDS, parseConnectionsCliArgs, runConnectionsCli } from "../src/connections-cli.ts";
import { CONNECTOR_HEALTH_CACHE_SINK, GITHUB_TOKEN_CACHE_SINK, IDENTITY_CACHE_SINK, OAUTH_TOKEN_CACHE_SINK } from "../src/connections-sinks.ts";

/**
 * WP-MC6a (K11): runbooken `docs/runbooks/WPMC6A_CONNECTIONS.md` er et KONTRAKTSDOKUMENT, ikke prosa: overgangstabellen, arsakskodene, avslagskodene, revisjons- og signalkodene, tallene (tidsgrenser, tak), kommandolisten, startproblemene og sinkene er last mot koden, hver filsti den
 * nevner finnes, SQL-blokkene er KJORT mot en ekte database (reparasjon, kontroll og gjenoppretting av `ENABLE ALWAYS`), og den pastar aldri noe er `VERIFIED` (kun `NOT VERIFIED` og bannerfrasen). Drifter koden fra dokumentet, blir denne testen rod.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DOC = readFileSync(join(ROOT, "docs/runbooks/WPMC6A_CONNECTIONS.md"), "utf8");
const section = (from: string, to: string): string => {
  const a = DOC.indexOf(from);
  const b = DOC.indexOf(to, a + from.length);
  expect(a, from).toBeGreaterThan(-1);
  expect(b, to).toBeGreaterThan(a);
  return DOC.slice(a, b);
};
/** Tabellrader (uten skille- og overskriftsrader). */
const rows = (text: string): string[][] => text.split("\n").filter((l) => l.startsWith("|") && !/^\|[-| ]+\|$/.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));

/** SQL-blokken som starter med `-- connections: <merke>` (ordrett, uten kodegjerdet). Feiler hvis blokken mangler eller finnes mer enn en gang. */
function runbookSql(marker: string): string {
  const found: string[] = [];
  for (const m of DOC.matchAll(/```sql\n([\s\S]*?)\n```/g)) {
    const body = m[1] as string;
    if (body.split("\n")[0]?.trim() === `-- connections: ${marker}`) found.push(body);
  }
  if (found.length !== 1) throw new Error(`runbooken skal ha NOYAKTIG en SQL-blokk «-- connections: ${marker}» (fant ${found.length})`);
  return found[0] as string;
}
const fill = (sql: string, values: Record<string, string>): string => Object.entries(values).reduce((acc, [k, v]) => acc.split(`<${k}>`).join(v), sql);
const MIGRATIONS = ["175_service_connections.sql", "176_provider_verifications.sql"].map((f) => readFileSync(join(ROOT, "modules/core/src/db/migrations", f), "utf8")).join("\n");

describe("struktur og banner", () => {
  it("har statusbanneret overst: DORMANT, ikke kjort mot NAS-en, ingenting VERIFIED, D-64 uten kjerneavhengighet, migrasjon 175 og 176, flagget", () => {
    const head = DOC.split("\n").slice(0, 8).join("\n");
    for (const needle of ["DORMANT", "IKKE KJØRT MOT NAS-en", "INGENTING ER `VERIFIED`", "CORE_DEPENDENCY_DECISION_REQUIRED=false", "Migrasjon: 175 og 176", MC_CONNECTIONS_ENV, "`off`/`observe`/`enforce`"]) expect(head, needle).toContain(needle);
  });

  it("de seksten nummererte seksjonene finnes i rekkefolge", () => {
    let at = -1;
    for (let i = 1; i <= 16; i += 1) {
      const next = DOC.indexOf(`\n## ${i}. `);
      expect(next, `§${i}`).toBeGreaterThan(at);
      at = next;
    }
    expect(DOC).not.toMatch(/\n## 17\. /);
  });

  it("pastar aldri VERIFIED: kun «NOT VERIFIED» og bannerfrasen", () => {
    const stripped = DOC.replace(/NOT VERIFIED/g, "").replace(/INGENTING ER `VERIFIED`/g, "");
    expect(stripped).not.toMatch(/(?<![A-Za-z_])VERIFIED(?![A-Za-z_])/);
  });

  it("ingen hemmelighet i dokumentet (den ene skanneren), og ingen person-, selskaps- eller e-postmarkorer", () => {
    expect(scanForSecrets(DOC).findings).toEqual([]);
    expect(DOC).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    expect(DOC).not.toMatch(/\b(?:ASA|Ltd|GmbH|Inc)\b/);
  });

  it("hver filsti dokumentet nevner i kode-spenn finnes (brace-ekspandert; plassholdere hoppes over)", () => {
    const paths = new Set<string>();
    for (const m of DOC.matchAll(/`((?:modules|apps|ops|infra|docs|packages|config)\/[^\s`]+)`/g)) {
      const raw = m[1] as string;
      if (/[<*]/.test(raw)) continue;
      const brace = /^(.*)\{([^}]+)\}(.*)$/.exec(raw);
      if (brace) for (const alt of (brace[2] as string).split(",")) paths.add(`${brace[1]}${alt}${brace[3]}`);
      else paths.add(raw);
    }
    expect(paths.size).toBeGreaterThan(15);
    for (const p of paths) expect(existsSync(join(ROOT, p.replace(/\.$/, ""))) || existsSync(join(ROOT, p.replace(/\/$/, ""))), p).toBe(true);
  });
});

describe("modellen (§2) er last mot kontrakten", () => {
  const s2 = (): string => section("## 2. Modellen", "## 3.");

  it("overgangstabellen er CONNECTION_TRANSITIONS (alle statuser, i rekkefolge), og retired er terminal", () => {
    const text = s2();
    const table = rows(text.slice(text.indexOf("| Fra | Til |"), text.indexOf("`resume` går tilbake"))).filter((r) => r[0] !== "Fra");
    expect(table.map((r) => r[0])).toEqual([...CONNECTION_STATUSES]);
    for (const [from, to] of table) expect((to as string) === "-" ? [] : (to as string).split(", "), from).toEqual([...CONNECTION_TRANSITIONS[from as keyof typeof CONNECTION_TRANSITIONS]]);
  });

  it("arsakstabellen er CONNECTION_EVENT_REASONS (alle hendelsestyper, i rekkefolge)", () => {
    const text = s2();
    const table = rows(text.slice(text.indexOf("| Hendelse | Tillatte årsaker |"), text.indexOf("**Databasevakter"))).filter((r) => r[0] !== "Hendelse");
    expect(table.map((r) => r[0])).toEqual([...CONNECTION_EVENT_TYPES]);
    for (const [type, reasons] of table) expect((reasons as string).split(", "), type).toEqual([...CONNECTION_EVENT_REASONS[type as keyof typeof CONNECTION_EVENT_REASONS]]);
  });

  it("vaktene og tabellene dokumentet navngir finnes i migrasjonene, og de atte ENABLE ALWAYS-triggerne er de samme som i SQL-blokken", () => {
    for (const name of [
      "service_connections_insert_guard", "service_connections_update_guard", "service_connections_requires_event_trg", "service_connections_no_delete", "service_connections_no_truncate", "service_connection_events_append_only",
      "service_connection_events_no_truncate", "service_connection_events_insert_guard", "service_connections_tenant", "service_connection_events_tenant", "provider_verifications_tenant", "provider_verification_events_tenant"
    ]) {
      expect(s2(), name).toContain(`\`${name}\``);
      expect(MIGRATIONS, name).toContain(name);
    }
    const fromMigration = [...MIGRATIONS.matchAll(/ALTER TABLE (\w+) ENABLE ALWAYS TRIGGER (\w+);/g)].map((m) => `${m[1]}.${m[2]}`).sort();
    const fromRunbook = [...runbookSql("enable-always").matchAll(/ALTER TABLE (\w+) ENABLE ALWAYS TRIGGER (\w+);/g)].map((m) => `${m[1]}.${m[2]}`).sort();
    expect(fromMigration).toHaveLength(8);
    expect(fromRunbook).toEqual(fromMigration);
    const check = runbookSql("kontroll-tgenabled");
    for (const needle of ["pg_trigger", "tgenabled", "'service_connections', 'service_connection_events', 'provider_verifications', 'provider_verification_events'", "NOT t.tgisinternal"]) expect(check, needle).toContain(needle);
  });
});

describe("gate, invalidering, sveip og provider-verifisering (§3, §5, §6, §7) er last mot koden", () => {
  it("§3: avslagskodene (intern liste), den ene klientkoden, tidsgrensen (5 s) og taket (50 levende rader) er de samme som i koden", () => {
    const s3 = section("## 3. Gate i Tool Gateway", "## 4.");
    for (const code of CONNECTION_DENIAL_CODES) expect(s3, code).toContain(`\`${code}\``);
    expect(s3).toContain(`\`${CONNECTION_CLIENT_DENIAL_REASON}\``);
    expect(DEFAULT_CONNECTION_GATE_TIMEOUT_MS).toBe(5_000);
    expect(s3).toContain("5 s (`DEFAULT_CONNECTION_GATE_TIMEOUT_MS`");
    expect(CONNECTION_CANDIDATES_MAX).toBe(50);
    expect(s3).toContain("**50 levende rader** per kall (`CONNECTION_CANDIDATES_MAX`");
    // fiksrunde 2 (F1): representanten er PER CONNECTOR og status (partisjonen på status alene skjulte en eldre connectors avviklede rad)
    for (const needle of ["`recheck_connection_unavailable`", "ÉN representant per connector og status", "`observe`", "`enforce`", "`connection.denied`", "`connection.would_deny`", "`legacy`"]) expect(s3, needle).toContain(needle);
    expect(s3).not.toContain("ÉN representant per status");
  });

  it("§5: tidsgrensen for sinkene (2 s), pollerens standardverdier (10 s, 60 s, 100, 3, 200), sidetaket (100) og haleavgrensningen (10 minutter) er de samme som i koden; sinknavnene er konstantene", () => {
    const s5 = section("## 5. Tilbakekalling og invalidering", "## 6.");
    expect(DEFAULT_INVALIDATION_SINK_TIMEOUT_MS).toBe(2_000);
    expect(MAX_POLL_PAGES_PER_TENANT).toBe(100);
    expect(POLL_FAILURE_LAG_CAP_MS).toBe(10 * 60_000);
    const poller = new ConnectionInvalidationPoller({ pool: {} as never, invalidator: new ConnectionInvalidator(), catalog: testCatalog(), signals: { emit: () => undefined }, listTenants: async () => [] }) as unknown as Record<string, unknown>;
    expect([poller["intervalMs"], poller["overlapMs"], poller["batch"], poller["maxAttempts"], poller["tenantLimit"]]).toEqual([10_000, 60_000, 100, 3, 200]);
    for (const needle of ["pollintervallet (standard 10 s)", "2 s (`DEFAULT_INVALIDATION_SINK_TIMEOUT_MS`)", "høyst 3 forsøk", "overlappende vindu (60 s", "side på 100 hendelser", "høyst 100 sider per tenant per runde, `MAX_POLL_PAGES_PER_TENANT`", "høyst 10 minutter bak, `POLL_FAILURE_LAG_CAP_MS`", "Høyst 200 tenanter"]) expect(s5, needle).toContain(needle);
    for (const sink of [IDENTITY_CACHE_SINK, OAUTH_TOKEN_CACHE_SINK, CONNECTOR_HEALTH_CACHE_SINK, GITHUB_TOKEN_CACHE_SINK]) expect(s5, sink).toContain(`\`${sink}\``);
    expect(s5).toContain("`invalidation_partial`");
  });

  it("§6 og §8: sveiptaket (5000 totalt, omganger på 200; --limit 1-9999), EV-17-taket (2000), sveipets aktor og de tre malingene er i dokumentet", () => {
    // fiksrunde 1 (A-L3): taket er det TOTALE antallet per tenant (var 200 uten markør), lest i omganger på 200 over en nøkkelmarkør
    expect(DEFAULT_SWEEP_LIMIT).toBe(5_000);
    expect(DEFAULT_SWEEP_BATCH_SIZE).toBe(200);
    expect(() => parseConnectionsCliArgs(["sweep", "--tenant", "t", "--limit", "9999"])).not.toThrow();
    expect(() => parseConnectionsCliArgs(["sweep", "--tenant", "t", "--limit", "10000"])).toThrow();
    expect(() => parseConnectionsCliArgs(["sweep", "--tenant", "t", "--limit", "0"])).toThrow();
    expect(EV17_CONNECTION_MAX_ROWS).toBe(2000);
    const s6 = section("## 6. Sveipet", "## 7.");
    for (const needle of [
      "standard tak 5000 levende tilkoblinger per tenant, `DEFAULT_SWEEP_LIMIT`", "lest i omganger på 200, `DEFAULT_SWEEP_BATCH_SIZE`", "`connection_id > siste`", "`--limit` 1-9999 er det TOTALE taket per tenant", "TAK NÅDD", "`system:connection_sweep`", "`connection.swept`", "STRAMMER KUN INN"
    ]) expect(s6, needle).toContain(needle);
    expect(s6).not.toContain("standard 200 tilkoblinger per tenant");
    const s8 = section("## 8. EV-17-koblingen", "## 9.");
    for (const needle of ["`revoked_without_replacement`", "`verification_expired`", "`verification_failed`", "`degraded`", "høyst 2000 rader (`EV17_CONNECTION_MAX_ROWS`", "BYTE-FOR-BYTE", "ingen egen rotator"]) expect(s8, needle).toContain(needle);
  });

  it("§7: statusene, funksjonene en verifisering kan sperre og rerun-arsakene er de samme som i kontrakten", () => {
    const s7 = section("## 7. Provider-verifisering", "## 8.");
    for (const status of PROVIDER_VERIFICATION_STATUSES) expect(s7, status).toContain(`\`${status}\``);
    for (const fn of PROVIDER_GATED_FUNCTIONS) expect(s7, fn).toContain(`\`${fn}\``);
    for (const reason of PROVIDER_VERIFICATION_RERUN_REASONS) expect(s7, reason).toContain(`\`${reason}\``);
    expect(s7).toContain("BUILT_UNWIRED");
  });

  it("§3 (fiksrunde 1): deny-wins, startsjekk mot re-sjekk (D5), dedupe-konstantene og at den ukvalifiserte påstanden ikke finnes i dokumentet eller i gateway.ts", () => {
    expect([...CONNECTION_STOPPING_DENIAL_CODES]).toEqual(["connection_revoked", "connection_suspended"]);
    expect(DEFAULT_CONNECTION_GATE_DEDUPE_WINDOW_MS).toBe(60_000);
    expect(DEFAULT_CONNECTION_GATE_DEDUPE_MAX_KEYS).toBe(2_048);
    const s3 = section("## 3. Gate i Tool Gateway", "## 4.");
    for (const needle of [
      "DENY-WINS per connector", "`connection_revoked`/`connection_suspended`", "`resume`", "`retire`", "`findByCredentialRef`/`sref_`", "DEFERRED til MC6b/MC9", "hver `retire` avdekker den neste", "kun startsjekken", "ETTER godkjenningens `decision.commit`", "FAIL-SAFE",
      "`recheck_connection_unavailable`", "standard 60 s", "`DEFAULT_CONNECTION_GATE_DEDUPE_WINDOW_MS`", "2048 nøkler", "`DEFAULT_CONNECTION_GATE_DEDUPE_MAX_KEYS`", "`suppressed_count`", "`tool.denied`", "PARTIAL"
    ]) expect(s3, needle).toContain(needle);
    // påstanden «en nektet tilkobling leser aldri en hemmelighet og brenner aldri en godkjenning» gjelder KUN startsjekken (review B, F3): den ukvalifiserte formen skal ikke finnes igjen
    const gateway = readFileSync(join(ROOT, "modules/tool-gateway/src/gateway.ts"), "utf8");
    for (const text of [DOC, gateway]) expect(text).not.toMatch(/en nektet tilkobling\s+(?:leser aldri en hemmelighet og brenner aldri en godkjenning|verken leser en hemmelighet eller brenner en godkjenning)/);
    for (const needle of ["ALLEREDE VED START (startsjekken)", "ligger ETTER hemmelighetsoppløsningen og ETTER `decision.commit`", "FAIL-SAFE"]) expect(gateway, needle).toContain(needle);
  });

  it("§1, §13 og §15 (fiksrunde 1): AI-egress er DEFERRED til MC6b (gaten sperrer kun Tool Gateway-kall), seeding er BUILT_UNWIRED, og de åpne PARTIAL/DEFERRED-punktene er navngitt", () => {
    const s1 = section("## 1. Oversikt", "## 2.");
    for (const needle of ["AI-egress via ModelGateway", "DEFERRED til MC6b", "sperrer kun Tool Gateway-kall", "BUILT_UNWIRED"]) expect(s1, needle).toContain(needle);
    const s13 = section("## 13. NOT VERIFIED", "## 14.");
    for (const needle of ["AI-egress via ModelGateway: DEFERRED til MC6b", "sperrer kun Tool Gateway-kall", "`seedForOrganization` er BUILT_UNWIRED", "NOT VERIFIED", "boot smoke", "`apps/api/test/wpmc6a-fix1-flow.test.ts`", "Ikke bevist (PARTIAL)"]) expect(s13, needle).toContain(needle);
    const s15 = section("## 15. Begrensninger", "## 16.");
    for (const needle of [
      "Deny-wins er per connector og omfang", "DEFERRED til MC6b/MC9", "Dedupe av portens revisjon", "Seeding og `blocks`", "Sveipet og organisasjonen", "`valueLike`", "`terminalSafe`", "Poller-vinduet (A-L8", "ca. 120 s", "Sletting (A-L5", "`IDENTITY_SCAFFOLD`",
      "(A-L7", "(A-I2)", "(A-I8)", "A-L6"
    ]) expect(s15, needle).toContain(needle);
  });

  it("§3 og §15 (fiksrunde 2, F2): dedupe-nøkkelen har handlingsklassen, mens verktøy og person bevisst er utenfor (høyst fire rader per tilkobling, kode og modus per vindu)", () => {
    const s3 = section("## 3. Gate i Tool Gateway", "## 4.");
    for (const needle of ["(tenant, tilkobling eller connector, kode, modus, handlingsklasse)", "samme tilkobling, kode og handlingsklasse slås sammen innenfor vinduet", "høyst fire rader per tilkobling, kode og modus per vindu"]) expect(s3, needle).toContain(needle);
    // den gamle formuleringen (verktøy og personer slås sammen uten klassen) skal ikke finnes igjen
    expect(s3).not.toContain("(tenant, tilkobling eller connector, kode, modus) revideres");
    const s15 = section("## 15. Begrensninger", "## 16.");
    for (const needle of ["handlingsklassene (A, B, C, D) holdes adskilt", "verktøy og person er bevisst utenfor nøkkelen", "høyst fire rader per tilkobling, kode og modus per vindu"]) expect(s15, needle).toContain(needle);
  });

  it("§15 (fiksrunde 2, F3): dedupe-vinduet starter ved første FORSØK på å lagre (best effort), og det står som en begrensning, ikke som en garanti", () => {
    const s15 = section("## 15. Begrensninger", "## 16.");
    for (const needle of [
      "Revisjonen er best effort, og vinduet starter ved første FORSØK på å lagre",
      "feiler både revisjonen og signalet på første nekting, lagres ingenting for neste nekting i vinduet (kun talt i minnet)",
      "selve nektingen og gatewayens `tool.denied` per kall berøres ikke",
      "første nekting per vindu forsøkes alltid revidert"
    ]) expect(s15, needle).toContain(needle);
    // den ukvalifiserte påstanden (første nekting REVIDERES alltid) skal ikke finnes igjen (revisjonen er best effort)
    expect(s15).not.toContain("første nekting per vindu revideres alltid");
    expect(DOC).not.toContain("første nekting per vindu revideres alltid");
  });

  it("§11 og §15 (fiksrunde 2, F6): restore av en eldre backup kan miste en tilbakekalling, registeret styrer kun Tool Gateway-kall (varselkanalene og live-skriptene er navngitt), og worker-koblingen er kun strukturelt bevist", () => {
    const s11 = section("## 11. Rollback og gjenoppretting", "## 12.");
    for (const needle of ["Restore av en ELDRE backup gjenoppliver eldre radstatus", "en tilbakekalling gjort etter backup-tidspunktet kan gå tapt og må gjentas", "kontroller med `status --tenant` etter restore"]) expect(s11, needle).toContain(needle);
    const s15 = section("## 15. Begrensninger", "## 16.");
    for (const needle of [
      "Registeret styrer kun Tool Gateway-kall", "Direkte (ikke-gateway) leverandørstier styres ikke", "watchdog-varselet (`modules/watchdog/src/watchdog.ts`)", "sikkerhetsvarselkanalen (`apps/api/src/security-alert-channel.ts`, Telegram)", "stemme og ModelGateway (DEFERRED til MC6b)",
      "Nødvarsler stoppes bevisst ikke av en tilbakekalling",
      "Manuelle live-akseptanseskript (`apps/api/scripts`, `modules/*/scripts/*-live.ts`) bygger `ToolGateway` uten tilkoblinger og styres ikke av registeret", "kun `main.ts` og `worker-main.ts` er produksjonsrøtter",
      "Worker-koblingen er kun strukturelt bevist"
    ]) expect(s15, needle).toContain(needle);
    // §1 peker videre til de direkte stiene
    expect(section("## 1. Oversikt", "## 2.")).toContain("direkte leverandørstier i §15");
    // filene som navngis finnes (stiene med `*` hoppes over av stivakten og sjekkes her)
    for (const file of ["modules/watchdog/src/watchdog.ts", "apps/api/src/security-alert-channel.ts"]) expect(existsSync(join(ROOT, file)), file).toBe(true);
    expect(existsSync(join(ROOT, "apps/api/scripts"))).toBe(true);
    // live-skriptene (`apps/api/scripts`, `modules/*/scripts`) bygger ToolGateway uten tilkoblinger: ingen av dem nevner tilkoblingsoppstarten, porten eller flagget
    const scriptDirs = ["apps/api/scripts", ...readdirSync(join(ROOT, "modules")).map((m) => `modules/${m}/scripts`)].filter((d) => existsSync(join(ROOT, d)));
    const gatewayScripts = scriptDirs.flatMap((d) => readdirSync(join(ROOT, d)).filter((f) => f.endsWith(".ts")).map((f) => `${d}/${f}`)).filter((f) => readFileSync(join(ROOT, f), "utf8").includes("new ToolGateway("));
    expect(gatewayScripts.length).toBeGreaterThan(10);
    for (const script of gatewayScripts) expect(readFileSync(join(ROOT, script), "utf8"), script).not.toMatch(/connectionsOrExit|connections-wiring|ConnectionAccessGate|JARVIS_MC_CONNECTIONS|MC_CONNECTIONS_ENV/);
    // kun `main.ts` og `worker-main.ts` er produksjonsrøtter for tilkoblingsoppstarten
    const callers = readdirSync(join(ROOT, "apps/api/src")).filter((f) => f.endsWith(".ts") && readFileSync(join(ROOT, "apps/api/src", f), "utf8").includes("await connectionsOrExit(")).sort();
    expect(callers).toEqual(["main.ts", "worker-main.ts"]);
  });

  it("§1, §13 og §15 (fiksrunde 2, F10): worker-koblingen er dekket KUN av den strukturelle AST-vakten; ingen kjørende test feller en fjernet worker-spredning, og et nektet verktøykall gjennom worker-prosessen er NOT VERIFIED (planlagt i SYS-INT)", () => {
    const s13 = section("## 13. NOT VERIFIED", "## 14.");
    const s15 = section("## 15. Begrensninger", "## 16.");
    for (const [name, text] of [["§13", s13], ["§15", s15]] as const) {
      for (const needle of [
        "dekket KUN av den strukturelle AST-vakten (`wpmc6a-fix1-entry-wiring`)", "ingen kjørende test feller en fjernet worker-spredning (RW2", "fordi workeren har ingen rute",
        "et nektet verktøykall gjennom worker-prosessen er IKKE verifisert (NOT VERIFIED)", "den kjørende worker-flyten er planlagt i SYS-INT"
      ]) expect(text, `${name}: ${needle}`).toContain(needle);
    }
    // api-siden er derimot vernet av en kjørende test (boot-smoke), og ingen kode er endret i denne runden
    for (const needle of ["boot-smoke viser kun at workeren starter og at pollerne nås", "flyttesten (`wpmc6a-fix1-flow`) bygger sin egen `ToolGateway`", "Api-prosessen er vernet av en kjørende test (boot-smoke B5/B7", "Ingen kodeendring i `gateway.ts`, `main.ts` eller `worker-main.ts` i fiksrunde 2"]) expect(s15, needle).toContain(needle);
    // statusen i §1 sier PARTIAL for oppstarten (ikke bare WIRED)
    expect(section("## 1. Oversikt", "## 2.")).toContain("PARTIAL: at workerens `ToolGateway` får porten er kun strukturelt bevist (§13 og §15)");
    // den gamle påstanden (kall gjennom worker-prosessen er dekket av inngangsvakten og flyttesten) skal ikke finnes igjen
    expect(DOC).not.toContain("er kun dekket av inngangsvakten og flyttesten");
    // dokumentet beskriver koden og testene slik de er: begge spredningslinjene finnes (fjernes worker-linjen, feller kun AST-vakten), og vakten og flyttesten finnes
    expect(readFileSync(join(ROOT, "apps/api/src/worker-main.ts"), "utf8")).toContain("  ...connections.gateway,");
    expect(readFileSync(join(ROOT, "apps/api/src/main.ts"), "utf8")).toContain("    ...connections.gateway,");
    for (const file of ["apps/api/test/wpmc6a-fix1-entry-wiring.test.ts", "apps/api/test/wpmc6a-fix1-flow.test.ts", "apps/api/test/wpmc6a-boot-smoke.test.ts"]) expect(existsSync(join(ROOT, file)), file).toBe(true);
  });

  it("§3, §11 og §15 (fiksrunde 2, F11): første link beholder verified (PARTIAL), taket er høyst ca. 48-50 levende rader, DateStyle ISO er en forutsetning (ikke herdet), kanttilfellene og main-diff-hoppet er navngitt", () => {
    const s3 = section("## 3. Gate i Tool Gateway", "## 4.");
    const s11 = section("## 11. Rollback og gjenoppretting", "## 12.");
    const s15 = section("## 15. Begrensninger", "## 16.");
    // (2) taket: LIMIT 51 teller også én representant per avsluttet status
    for (const [name, text] of [["§3", s3], ["§15", s15]] as const) expect(text, name).toContain("høyst ca. 48-50 levende rader");
    expect(s15).toContain("høyst ca. 48-50 levende rader per kall (fail closed over taket");
    expect(s15).toContain("`LIMIT 51` oppdager overskridelsen");
    expect(s15).not.toContain("en connector kan ha høyst 50 levende tilkoblinger");
    // (1) første link
    for (const needle of ["Første `link` beholder `verified`", "ref `null` til ref", "beholdes en eksisterende `verified`", "`activate` slipper raden gjennom", "gjelder kun ved BYTTE av en eksisterende referanse (`secret_ref_replaced`)"]) expect(s15, needle).toContain(needle);
    // (3) DateStyle: dokumentert (alternativ b), ikke bygget
    for (const needle of ["Forutsetning: `DateStyle=ISO`", "PARTIAL, ikke herdet", "date/time field value out of range", "for dag 12 eller lavere, lydløst byttet dag og måned", "er IKKE bygget"]) expect(s11, needle).toContain(needle);
    // (4) kjente, aksepterte kanttilfeller
    for (const needle of [
      "Kjente, aksepterte kanttilfeller", "Likt `occurred_at` i hendelseskjeden (L4; uoppnåelig i drift)", "`occurred_at = clock_timestamp()`", "en fremmednøkkelfeil (23503) uten kjent begrensning gir koden `tenant_not_found`",
      "`row_invalid` stopper ikke connectoren når en annen rad er tilgjengelig", "et ikke-heltall gir en brøk-`LIMIT`", "CLI-en begrenser `--limit` til heltall 1-9999"
    ]) expect(s15, needle).toContain(needle);
    // (5) main-diff
    for (const needle of ["`wpmc6a-main-diff` hopper over etter merge til main", "hopper permanent over når pakken ligger på main", "pakken ligger allerede på main: differensialet er tomt", "AV-differensialen mot basen forsvinner da, by design"]) expect(s15, needle).toContain(needle);
    // dokumentet beskriver koden slik den er: taket, LIMIT 51 og representantene; første link vs. bytte; sveipets CLI-grense; main-diffens hoppmelding
    const store = readFileSync(join(ROOT, "modules/core/src/connections/store.ts"), "utf8");
    expect(CONNECTION_CANDIDATES_MAX).toBe(50);
    expect(store).toContain("LIMIT ${CONNECTION_CANDIDATES_MAX + 1}");
    const registry = readFileSync(join(ROOT, "modules/core/src/connections/registry.ts"), "utf8");
    expect(registry).toContain('row.secret_ref_id === null ? "secret_ref_linked" : "secret_ref_replaced"');
    expect(registry).toContain('reason === "secret_ref_replaced" && row.verification_status === "verified"');
    expect(readFileSync(join(ROOT, "modules/tool-gateway/test/wpmc6a-main-diff.test.ts"), "utf8")).toContain("pakken ligger allerede på main: differensialet er tomt");
    expect(readFileSync(join(ROOT, "modules/watchdog/src/backup.ts"), "utf8")).toContain("EXACT_TIMESTAMP_TYPES");
  });

  it("§15 (fiksrunde 2, F7): restore interpolerer identifikatorer uten sitat (reservert ord gir syntaksfeil, fail closed), og resume leser secret_ref uten radlås (TOCTOU, akseptert); begge er PARTIAL uten kodeendring", () => {
    const s15 = section("## 15. Begrensninger", "## 16.");
    for (const needle of [
      "`resetRestoredSequences` interpolerer tabell- og kolonnenavn uten anførselstegn etter regex-vakten", "et reservert ord som kolonnenavn gir en syntaksfeil og en avbrutt restore (fail closed",
      "Tier-1 har fem kjente identitetskolonner (`audit_events.audit_id`, `cost_events.cost_id`, `entity_security_tier_events.event_id` (WP-MCE1), `events.seq`, `memory_versions.version_id`)",
      "`resume` kontrollerer med `assertSecretRefLive`", "leser `secret_refs` uten radlås", "(TOCTOU)", "MC5b-resolveren nekter en tilbakekalt referanse ved kall uansett registeret"
    ]) expect(s15, needle).toContain(needle);
    // dokumentet beskriver koden slik den er: vakten finnes, interpolasjonen er uten sitat, og assertSecretRefLive leser secret_refs uten FOR UPDATE
    const backup = readFileSync(join(ROOT, "modules/watchdog/src/backup.ts"), "utf8");
    expect(backup).toContain("const SIMPLE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;");
    expect(backup).toContain("FROM (SELECT max(${column}) AS v FROM ${table}) m");
    const registry = readFileSync(join(ROOT, "modules/core/src/connections/registry.ts"), "utf8");
    expect(registry).toContain('SELECT status FROM secret_refs WHERE tenant_id = $1 AND secret_ref_id = $2", [row.tenant_id, row.secret_ref_id]');
    expect(registry).not.toMatch(/FROM secret_refs WHERE tenant_id = \$1 AND secret_ref_id = \$2[^"]*FOR UPDATE/);
  });
});

describe("CLI (§9) og oppstart (§10) er last mot koden", () => {
  const minimal: Record<string, string[]> = {
    status: [], list: ["--tenant", "t"], show: ["--tenant", "t", "--connection", `conn_${"a".repeat(26)}`], register: ["--tenant", "t", "--environment", "prod", "--mode", "organization_owned", "--connector", "slack", "--label", "acct_x", "--data-class", "PRIVATE"],
    link: ["--tenant", "t", "--connection", `conn_${"a".repeat(26)}`, "--secret-ref", `sref_${"a".repeat(26)}`], verify: ["--tenant", "t", "--connection", `conn_${"a".repeat(26)}`, "--outcome", "verified"],
    activate: ["--tenant", "t", "--connection", `conn_${"a".repeat(26)}`], suspend: ["--tenant", "t", "--connection", `conn_${"a".repeat(26)}`, "--reason", "owner_decision"],
    resume: ["--tenant", "t", "--connection", `conn_${"a".repeat(26)}`, "--reason", "owner_decision"], revoke: ["--tenant", "t", "--connection", `conn_${"a".repeat(26)}`, "--reason", "owner_decision"],
    retire: ["--tenant", "t", "--connection", `conn_${"a".repeat(26)}`, "--reason", "owner_decision"], "suspend-all": ["--tenant", "t", "--reason", "owner_decision"], "revoke-all": ["--tenant", "t", "--reason", "owner_decision"],
    sweep: ["--tenant", "t"], "provider-list": ["--tenant", "t"], "provider-seed": ["--tenant", "t", "--providers", "openai"], "provider-set": ["--tenant", "t", "--verification", `pver_${"a".repeat(26)}`, "--to", "pending"],
    "provider-rerun": ["--tenant", "t", "--provider", "openai", "--reason", "owner_decision"]
  };

  it("kommandotabellen er CONNECTIONS_COMMANDS (samme rekkefolge), og «skriver ja» er noyaktig kommandoene som tar --confirm (de som kun leser avviser --confirm)", () => {
    const s9 = section("## 9. CLI-er", "## 10.");
    const table = rows(s9.slice(s9.indexOf("| Kommando |"), s9.indexOf("**Sikkerhet:**"))).filter((r) => r[0] !== "Kommando");
    expect(table.map((r) => (r[0] as string).replace(/`/g, ""))).toEqual([...CONNECTIONS_COMMANDS]);
    expect(Object.keys(minimal)).toEqual([...CONNECTIONS_COMMANDS]);
    for (const [name, writes, confirm] of table) {
      const command = (name as string).replace(/`/g, "");
      expect(() => parseConnectionsCliArgs([command, ...(minimal[command] as string[])]), command).not.toThrow();
      const withConfirm = (): unknown => parseConnectionsCliArgs([command, ...(minimal[command] as string[]), "--confirm", "x"]);
      if (writes === "ja") {
        expect(withConfirm, command).not.toThrow();
        expect(confirm, command).not.toBe("-");
      } else {
        expect(withConfirm, command).toThrow();
        expect(confirm, command).toBe("-");
      }
    }
  });

  it("§9 og §10 navngir exit-kodene, kontrollene i status og startproblemene (kodene fra kontrakten), og flagget finnes i riktige tjenester og i .env.example", () => {
    const s9 = section("## 9. CLI-er", "## 10.");
    for (const needle of ["**DRY-RUN**", "`SET CONSTRAINTS ALL IMMEDIATE`", "`terminalSafe`", "`redactForLog`", "**exit 3**", "**ADVARSEL**", "**KJØRINGEN HAR IKKE NÅDD ALLE**", "§12", "`SERVICE_ENV.migrate`", "avgrenset til 200 rader"]) expect(s9, needle).toContain(needle);
    const s10 = section("## 10. Utrulling", "## 11.");
    const problems = new Set<string>();
    for (const env of [{ [MC_CONNECTIONS_ENV]: "Enforce" }, { [MC_CONNECTIONS_ENV]: "observe" }, { [MC_CONNECTIONS_ENV]: "enforce", JARVIS_ENV: "production" }]) for (const p of connectionsConfigProblems(env)) problems.add(p);
    expect([...problems].sort()).toEqual(["connections_environment_invalid", "connections_environment_missing", "connections_mode_invalid"]);
    for (const code of problems) expect(s9, code).toContain(`\`${code}\``);
    for (const type of CONNECTION_AUDIT_TYPES) expect(s10, type).toContain(`\`${type}\``);
    for (const kind of CONNECTION_SIGNAL_KINDS) expect(s10, kind).toContain(`\`${kind}\``);
    const wiring = readFileSync(join(ROOT, "apps/api/src/connections-wiring.ts"), "utf8");
    for (const msg of ["mc_connections_enabled", "mc_connections_caches_attached", "mc_connections_config_invalid_refusing_to_start", "mc_connections_startup_failed_refusing_to_start", "mc_connections_row_invalid"]) {
      expect(s10 + section("## 2. Modellen", "## 3."), msg).toContain(`\`${msg}\``);
      expect(wiring, msg).toContain(msg);
    }
    for (const service of ["api", "worker", "migrate"] as const) expect(SERVICE_ENV[service], service).toContain(MC_CONNECTIONS_ENV);
    for (const service of Object.keys(SERVICE_ENV).filter((s) => !["api", "worker", "migrate"].includes(s))) expect(SERVICE_ENV[service], service).not.toContain(MC_CONNECTIONS_ENV);
    const envExample = readFileSync(join(ROOT, ".env.example"), "utf8");
    expect(envExample).toContain(MC_CONNECTIONS_ENV);
  });

  it("§9 (fiksrunde 1): forhåndsvisningens faste tekster (MERK, EFFEKT, ADVARSEL) og reserven for nødbremsen står både i CLI-en og i runbooken", () => {
    const cli = readFileSync(join(ROOT, "apps/api/src/connections-cli.ts"), "utf8");
    const s9 = section("## 9. CLI-er", "## 10.");
    for (const text of ["MERK:", "EFFEKT (deny-wins)", "ADVARSEL:", "FALLBACK"]) {
      expect(cli, text).toContain(text);
      expect(s9, text).toContain(text);
    }
    // kommandolinjen reserven skriver per tilkobling (kun id-er og faste koder) er den samme som dokumentert
    expect(cli).toContain("--tenant ${scope.tenant} --connection ${id} --reason ${scope.reason} --confirm ${id}");
    for (const needle of ["<suspend|revoke> --tenant <tenant> --connection <id> --reason <årsak> --confirm <id>", "UTFØRES ikke når dry-run selv feiler", "høyst 200 linjer", "ingen ny semantikk i `--confirm`"]) expect(s9, needle).toContain(needle);
  });

  it("§9 (fiksrunde 2, F4): forhåndsvisningen av en organisasjonseid rad lister personers delegerte rader (linjeformatet står både i CLI-en og i runbooken), og «ingen andre rader finnes nå» står kun uten dem", () => {
    const cli = readFileSync(join(ROOT, "apps/api/src/connections-cli.ts"), "utf8");
    const s9 = section("## 9. CLI-er", "## 10.");
    for (const text of ["delegerte rader for personer (", "de gjelder kun sin egen person, men en stoppet organisasjonsrad stopper dem også"]) expect(cli, text).toContain(text);
    for (const needle of ["`delegerte rader for personer (N): <id> (<status>, person <person>)`", "høyst ti, så «og N til»", "avviklede er ikke med", "de gjelder kun sin egen person, men en stoppet organisasjonsrad stopper dem også", "«ingen andre rader finnes nå» står kun når heller ingen delegerte rader finnes"]) expect(s9, needle).toContain(needle);
  });

  it("§11 (fiksrunde 1, A-M1): sekvensgjenopprettingen og unikhetsreglene dokumentet navngir finnes i koden og i migrasjonene", () => {
    const s11 = section("## 11. Rollback og gjenoppretting", "## 12.");
    const backup = readFileSync(join(ROOT, "modules/watchdog/src/backup.ts"), "utf8");
    expect(backup).toContain("export async function resetRestoredSequences(");
    expect(backup).toMatch(/await resetRestoredSequences\(client, TIER1_TABLES\.filter/);
    const registry = readFileSync(join(ROOT, "modules/core/src/connections/registry.ts"), "utf8");
    const providers = readFileSync(join(ROOT, "modules/core/src/connections/providers.ts"), "utf8");
    for (const [code, source] of [["connection_registry_db_error:23505", registry], ["provider_verification_db_error:23505", providers]] as const) {
      expect(s11, code).toContain(code);
      expect(source, code).toContain(code);
    }
    for (const name of ["service_connections_live_label_uq", "service_connections_live_delegated_uq"]) {
      expect(s11, name).toContain(`\`${name}\``);
      expect(MIGRATIONS, name).toContain(name);
      expect(registry, name).toContain(name);
    }
    expect(s11).toContain("`provider_verifications_tenant_id_provider_kind_key`");
    expect(providers).toContain("provider_verifications_tenant_id_provider_kind_key");
    for (const needle of ["`resetRestoredSequences`", "`modules/watchdog/src/backup.ts`", "OVERRIDING SYSTEM VALUE", "`audit_events_pkey`", "STØRSTE verdien", "NOT VERIFIED"]) expect(s11, needle).toContain(needle);
    // tidsstempler med full presisjon: dokumentet navngir konstanten, og den finnes og brukes i backupen
    expect(backup).toContain("const EXACT_TIMESTAMP_TYPES");
    expect(backup).toContain("target.query({ text: args[0], types: EXACT_TIMESTAMP_TYPES })");
    expect(backup).toMatch(/return new BackupService\(withExactTimestamps\(this\.adminPool\)\)\.backup\(targetDir\);/);
    for (const needle of ["`EXACT_TIMESTAMP_TYPES`", "mikrosekund", "`service_connection_event_chain_broken`", "rå tekst"]) expect(s11, needle).toContain(needle);
  });
});

describe("SQL-blokkene i runbooken er KJORT mot en ekte database (§11 og §12)", () => {
  let kit: ConnectionsKit;
  const A = "tenant-a";

  beforeAll(async () => {
    kit = await ConnectionsKit.start("mc6a-runbook", [A]);
  }, 240_000);

  afterAll(async () => {
    await kit?.stop();
  }, 120_000);

  const triggers = async (): Promise<Array<{ tabell: string; trigger: string; tgenabled: string }>> =>
    (await kit.db.admin.query(runbookSql("kontroll-tgenabled"))).rows as Array<{ tabell: string; trigger: string; tgenabled: string }>;

  it("kontrollspørringen viser A for de atte ENABLE ALWAYS-triggerne og O for de ovrige; enable-always-blokken gjenoppretter en trigger som er satt tilbake til vanlig (og er idempotent)", async () => {
    const before = await triggers();
    const always = before.filter((r) => r.tgenabled === "A").map((r) => `${r.tabell}.${r.trigger}`).sort();
    const fromRunbook = [...runbookSql("enable-always").matchAll(/ALTER TABLE (\w+) ENABLE ALWAYS TRIGGER (\w+);/g)].map((m) => `${m[1]}.${m[2]}`).sort();
    expect(always).toEqual(fromRunbook);
    expect(always).toHaveLength(8);
    expect(before.filter((r) => r.tgenabled !== "A").every((r) => r.tgenabled === "O")).toBe(true);
    expect(before.filter((r) => r.tgenabled !== "A").map((r) => r.trigger).sort()).toEqual([
      "provider_verification_events_insert_guard", "provider_verifications_insert_guard", "provider_verifications_requires_event_trg", "provider_verifications_update_guard", "service_connection_events_insert_guard",
      "service_connections_insert_guard", "service_connections_requires_event_trg", "service_connections_update_guard"
    ]);
    // en restore med --disable-triggers kan etterlate ENABLE (O) i stedet for ENABLE ALWAYS (A)
    await kit.db.admin.query("ALTER TABLE service_connections ENABLE TRIGGER service_connections_no_delete");
    await kit.db.admin.query("ALTER TABLE provider_verification_events ENABLE TRIGGER provider_verification_events_append_only");
    expect((await triggers()).filter((r) => r.tgenabled === "A")).toHaveLength(6);
    await kit.db.admin.query(runbookSql("enable-always"));
    expect(await triggers()).toEqual(before);
    await kit.db.admin.query(runbookSql("enable-always"));
    expect(await triggers()).toEqual(before);
  });

  it("reparer-rad: slar av og pa KUN update-vakten, setter tidene til hendelsenes forste og siste (ellers now()), rorer ingen annen rad, kolonne eller trigger; raden er lesbar etterpa", async () => {
    const repair = runbookSql("reparer-rad");
    expect(repair.match(/DISABLE TRIGGER (\w+)/g)).toEqual(["DISABLE TRIGGER service_connections_update_guard"]);
    expect(repair.match(/ENABLE TRIGGER (\w+)/g)).toEqual(["ENABLE TRIGGER service_connections_update_guard"]);
    expect(repair).not.toMatch(/ENABLE ALWAYS|DISABLE TRIGGER (ALL|USER)|session_replication_role/);
    expect(repair).toMatch(/SET created_at = [\s\S]*status_changed_at = /);
    // den utsatte hendelseskontrollen kjores FOR vakten settes pa igjen (ellers avviser PostgreSQL ALTER TABLE: «pending trigger events»)
    expect(repair).toMatch(/UPDATE service_connections[\s\S]*SET CONSTRAINTS ALL IMMEDIATE;\nALTER TABLE service_connections ENABLE TRIGGER/);
    expect(repair).not.toMatch(/\b(status|secret_ref_id|verification_status|verified_at|verification_expires_at|scopes|data_class) =/);
    const bad = await kit.active({ tenant_id: A });
    const other = await kit.active({ tenant_id: A, connector_id: "google_calendar" });
    const healthy = await kit.active({ tenant_id: A, connector_id: "gmail" });
    await kit.poison(bad.connection_id, "created_at = 'infinity', status_changed_at = '-infinity'");
    await kit.poison(other.connection_id, "created_at = 'infinity'");
    const events = (await kit.registry.events(A, bad.connection_id)).map((e) => `${e.event_type}:${e.occurred_at}`);
    const io = { out: [] as string[], err: [] as string[] };
    const run = async (argv: string[]): Promise<{ code: number; out: string }> => {
      io.out.length = 0;
      const code = await runConnectionsCli(argv, { owner: { owner_person_id: "o" }, pool: kit.db.admin, env: {}, io: { out: (l) => io.out.push(l), err: (l) => io.err.push(l) }, catalog: testCatalog() });
      return { code, out: io.out.join("\n") };
    };
    const beforeList = await run(["list", "--tenant", A]);
    expect(beforeList.out).toContain("ADVARSEL: tilkoblingsrader som IKKE lot seg tolke");
    expect(beforeList.out).toContain(bad.connection_id);
    expect(beforeList.out).toContain(other.connection_id);
    const row = (await kit.db.admin.query("SELECT status, secret_ref_id, verification_status, scopes, data_class FROM service_connections WHERE connection_id = $1", [bad.connection_id])).rows[0];
    await kit.db.admin.query(fill(repair, { "tenant-id": A, "connection-id": bad.connection_id }));
    const afterList = await run(["list", "--tenant", A]);
    expect(afterList.out).toContain(bad.connection_id);
    expect(afterList.out).toContain("ADVARSEL: tilkoblingsrader som IKKE lot seg tolke");
    expect(afterList.out).toMatch(new RegExp(`ADVARSEL[^\\n]*${other.connection_id}`));
    expect(afterList.out).not.toMatch(new RegExp(`ADVARSEL[^\\n]*${bad.connection_id}`));
    const after = (await kit.registry.get(A, bad.connection_id))!;
    expect(after.status).toBe("active");
    expect(Number.isFinite(Date.parse(after.created_at)) && Number.isFinite(Date.parse(after.status_changed_at))).toBe(true);
    expect(after.created_at).toBe((await kit.registry.events(A, bad.connection_id))[0]!.occurred_at);
    expect(after.status_changed_at).toBe((await kit.registry.events(A, bad.connection_id)).slice(-1)[0]!.occurred_at);
    expect((await kit.db.admin.query("SELECT status, secret_ref_id, verification_status, scopes, data_class FROM service_connections WHERE connection_id = $1", [bad.connection_id])).rows[0]).toEqual(row);
    expect((await kit.registry.events(A, bad.connection_id)).map((e) => `${e.event_type}:${e.occurred_at}`)).toEqual(events);
    expect((await kit.registry.get(A, healthy.connection_id))!.status).toBe("active");
    // den andre ødelagte raden er URØRT (blokken tar én rad per kjøring), og vakten er på igjen
    expect((await kit.db.admin.query("SELECT created_at = 'infinity' AS inf FROM service_connections WHERE connection_id = $1", [other.connection_id])).rows[0].inf).toBe(true);
    expect((await triggers()).find((r) => r.trigger === "service_connections_update_guard")!.tgenabled).toBe("O");
    // en ny kjøring på en frisk rad endrer ingenting (WHERE avgrenser til rader som faktisk er ødelagt)
    await kit.db.admin.query(fill(repair, { "tenant-id": A, "connection-id": healthy.connection_id }));
    expect((await kit.registry.get(A, healthy.connection_id))!.status).toBe("active");
    // og de lesbare radene virker med CLI-en etter reparasjonen (suspender den reparerte raden)
    const suspended = await run(["suspend", "--tenant", A, "--connection", bad.connection_id, "--reason", "owner_decision", "--confirm", bad.connection_id]);
    expect(suspended.code).toBe(0);
    expect((await kit.registry.get(A, bad.connection_id))!.status).toBe("suspended");
  });

  it("reparer-provider-rad: samme mønster for en verifiseringsrad (kun update-vakten, kun tidene, kun den ene raden)", async () => {
    const repair = runbookSql("reparer-provider-rad");
    expect(repair.match(/DISABLE TRIGGER (\w+)/g)).toEqual(["DISABLE TRIGGER provider_verifications_update_guard"]);
    expect(repair.match(/ENABLE TRIGGER (\w+)/g)).toEqual(["ENABLE TRIGGER provider_verifications_update_guard"]);
    expect(repair).not.toMatch(/ENABLE ALWAYS|DISABLE TRIGGER (ALL|USER)|session_replication_role/);
    expect(repair).toMatch(/UPDATE provider_verifications[\s\S]*SET CONSTRAINTS ALL IMMEDIATE;\nALTER TABLE provider_verifications ENABLE TRIGGER/);
    expect(repair).not.toMatch(/\b(status|evidence_ref|blocks|expires_at|verified_at) =/);
    await kit.providers.seedForOrganization(A, ["prov_rb"], ACTOR);
    const [legal, technical] = await kit.providers.list(A, { provider: "prov_rb" });
    await kit.passProvider(A, "prov_rb");
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET status_changed_at = 'infinity' WHERE verification_id = $1", [legal!.verification_id]), true);
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET created_at = '-infinity' WHERE verification_id = $1", [technical!.verification_id]), true);
    const io = { out: [] as string[], err: [] as string[] };
    const list = async (): Promise<string> => {
      io.out.length = 0;
      await runConnectionsCli(["provider-list", "--tenant", A, "--provider", "prov_rb"], { owner: { owner_person_id: "o" }, pool: kit.db.admin, env: {}, io: { out: (l) => io.out.push(l), err: (l) => io.err.push(l) }, catalog: testCatalog() });
      return io.out.join("\n");
    };
    expect(await list()).toContain("ADVARSEL: provider-verifiseringsrader som IKKE lot seg tolke");
    expect(await kit.providers.blocks(A, "prov_rb", "ai_data_egress")).toEqual({ blocked: true, reason: "failed" });
    await kit.db.admin.query(fill(repair, { "tenant-id": A, "verification-id": legal!.verification_id }));
    expect((await kit.providers.get(A, legal!.verification_id))!.status).toBe("passed");
    expect(await list()).toMatch(new RegExp(`ADVARSEL[^\\n]*${technical!.verification_id}`));
    expect(await list()).not.toMatch(new RegExp(`ADVARSEL[^\\n]*${legal!.verification_id}`));
    await kit.db.admin.query(fill(repair, { "tenant-id": A, "verification-id": technical!.verification_id }));
    expect(await list()).not.toContain("ADVARSEL");
    expect(await kit.providers.blocks(A, "prov_rb", "ai_data_egress")).toEqual({ blocked: false });
    expect((await triggers()).find((r) => r.trigger === "provider_verifications_update_guard")!.tgenabled).toBe("O");
  });
});
