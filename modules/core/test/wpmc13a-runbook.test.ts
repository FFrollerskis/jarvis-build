import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MINIMUM_RESPONSE_INTENTS, SECURITY_ALERT_REASON_CODES, SECURITY_ALERT_STATES, SECURITY_EVENT_ACTIONS, SECURITY_EVENT_REASONS, SECURITY_EVENT_RESERVED_ACTIONS, SECURITY_EVENT_SOURCES, SECURITY_RATE_LIMIT_CLASSES, SECURITY_RULE_IDS
} from "@jarvis/contracts";
import {
  CHANNEL_FAILURE_CODES, DEFAULT_SECURITY_DELIVERY_CONFIG, DEFAULT_SECURITY_FLOOD_CONFIG, DEFAULT_SECURITY_RATE_LIMIT_POLICY, SECURITY_ALERT_CHANNEL_ENV, SECURITY_DELIVERY_MAX_ATTEMPTS, SECURITY_RULES
} from "../src/index.ts";
import { stripComments } from "./support/sink-guard.ts";

/**
 * WP-MC13a: dokumentvakt for `docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md`. Runbooken er en del av leveransen (utrulling AV -> PÅ, selvtest av kanalen, rollback, hook-punkter, ærlig NOT VERIFIED og DEFERRED) og skal ikke råtne:
 *  - den har de påkrevde seksjonene i fast rekkefølge,
 *  - hver kode-/skriptsti den nevner finnes, og hver `wpmc13a-*`-test den peker på finnes,
 *  - den nevner ALLE handlinger, kilder, regler, intensjoner, tilstander, årsakskoder, rate-limit-klasser, feilkoder og miljønavn koden faktisk har (en ny verdi uten dokumentasjon feiler),
 *  - regeltabellen, rate-limit-standardene og flomtakene i dokumentet er de samme som i koden,
 *  - påstanden «ingen produsent er koblet» er sann (ingen annen kode bruker recorderen eller rate-limit-biblioteket),
 *  - den er ærlig (NOT VERIFIED, DEFERRED) og har ingen plassholdere, e-postadresser, telefonnumre eller personnavn.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md"), "utf8");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const section = (n: number): string => {
  const m = new RegExp(`^## ${n}\\. [^\\n]*\\n([\\s\\S]*?)(?=^## \\d+\\. |$(?![\\s\\S]))`, "m").exec(doc);
  return m?.[1] ?? "";
};

function expandBraces(path: string): string[] {
  const m = /^(.*)\{([^{}]+)\}(.*)$/.exec(path);
  return m === null ? [path] : (m[2] as string).split(",").flatMap((alt) => expandBraces(`${m[1]}${alt}${m[3]}`));
}

function findTest(name: string): boolean {
  const roots = ["apps", "modules", "packages", "ops"].map((r) => join(ROOT, r));
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (walk(full)) return true;
      } else if (entry === `${name}.test.ts` || entry === `${name}.test.mjs`) return true;
    }
    return false;
  };
  return roots.some(walk);
}

describe("struktur og ærlighet", () => {
  it("har de seksjonene i fast rekkefølge (1-16) med de riktige titlene for utrulling, hook-punkter, NOT VERIFIED og DEFERRED", () => {
    const headings = [...doc.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2] as string] as const);
    expect(headings.map(([n]) => n)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    expect(headings.find(([n]) => n === 4)?.[1]).toMatch(/Regeltabellen/);
    expect(headings.find(([n]) => n === 6)?.[1]).toMatch(/uavhengige varslingskanalen/);
    expect(headings.find(([n]) => n === 9)?.[1]).toMatch(/Flagg, utrulling og rollback/);
    expect(headings.find(([n]) => n === 10)?.[1]).toMatch(/HOOK POINTS/);
    expect(headings.find(([n]) => n === 14)?.[1]).toBe("NOT VERIFIED");
    expect(headings.find(([n]) => n === 15)?.[1]).toMatch(/DEFERRED og PARTIAL/);
    expect(headings.find(([n]) => n === 16)?.[1]).toMatch(/Forslag/);
  });

  it("er ærlig: status NOT VERIFIED, flagg AV = main, ingen ekte melding sendt, D-64 uberørt, ingen produsent koblet, og ingen plassholdere", () => {
    expect(doc).toMatch(/IKKE KJØRT MOT NAS-en, INGEN EKTE SMS ELLER TELEGRAM-MELDING ER SENDT, INGENTING ER `VERIFIED`/);
    expect(doc).toContain("`JARVIS_MC_SECEVENTS`");
    expect(doc).toContain("**flagg AV = main**");
    expect(doc).toContain("CORE_DEPENDENCY_DECISION_REQUIRED=false");
    expect(doc).toContain("`HARD_EXTERNAL_BLOCKER`");
    expect(doc).toContain("**Ingen produsent er koblet**");
    expect(doc).not.toMatch(/PLASSHOLDER|TODO|TBD|FIXME|XXX/);
    expect(doc.length).toBeGreaterThan(14_000);
    const notVerified = section(14);
    for (const text of ["NAS-en", "ekte SMS- eller Telegram-leverandør", "hemmelighetsleverandør", "118 tegn", "pg_restore"]) expect(notVerified, text).toContain(text);
  });

  it("har ingen e-postadresser, telefonnumre, URL-er med brukernavn eller personnavn (offentlig repo)", () => {
    expect(doc).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(doc).not.toMatch(/\+?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}\b(?!\d)/);
    // navnene bygges ved kjøring: selve vakten skal heller ikke skrive dem ut i et offentlig repo
    const forbidden = new RegExp([["Tob", "ias"], ["tswork", "flow"], ["FFroller", "skis"]].map((parts) => parts.join("")).join("|"));
    expect(doc).not.toMatch(forbidden);
  });

  it("fiks-runde 2 (delta-review) er ført ærlig: stormen beholder intensjonene (NF-1), vakten er en snubletråd og ikke en sikkerhetsgrense (NF-4, NF-10, også i vaktens eget filhode), og NF-3, NF-7, NF-8 og NF-9 står som PARTIAL/DEFERRED med konsekvens", () => {
    expect(section(4)).toContain("Intensjoner overlever stormen (NF-1)");
    expect(read("modules/core/src/security-events/rules.ts")).toMatch(/\.\.\.storm\.minimum_response, \.\.\.def\.intents, \.\.\.extraIntents\(def\.id, events\)/);
    const hooks = section(10);
    for (const text of ["Kjørelengde-regelen er grov (NF-7)", "ULID", "<prefiks>-<32 hex>", "base64url", "IKKE gjort"]) expect(hooks, text).toContain(text);
    const guard = section(11);
    for (const text of ["SNUBLETRÅD", "ikke en sikkerhetsgrense", "Den reelle grensen er databasen", "Vaktens omfang og kjente grenser", "Kallsted-vakt for recorderen (NF-10)"]) expect(guard, text).toContain(text);
    const header = read("modules/core/test/wpmc13a-structure-guard.test.ts");
    expect(header).toContain("SNUBLETRÅD");
    expect(header).toContain("IKKE en sikkerhetsgrense");
    const deferred = section(15);
    for (const id of ["NF-2", "NF-3", "NF-4", "NF-7", "NF-8", "NF-9", "NF-10"]) expect(deferred, id).toContain(id);
    expect(deferred).toContain("kritisk varsel i tenant nr. 1001");
    expect(deferred).toContain("`health_alert`-forbruker");
    for (const id of ["D-H", "D-I", "D-J", "D-K", "Q-katalog", "Q-varselmelding"]) expect(section(16), id).toContain(id);
    expect(doc).toContain("Fiks-runde 2 endrer ingen av disse radene og ingen rad i JX-matrisen");
  });

  it("fiks-runde 3 (delta-review 2) er ført ærlig: NF-11 (garantien gjelder de to første varslene; senere varsler kan vente ca. 45 til 160 min; herding utsatt), NF-12 («65» er plasser, ikke kanalkall), NF-13 (vaktens omfang er `<pakke>/src`, eksportlisten er pinnet) og INFO-rettelsene (`limit`, per prosess, DB-klokke, ytelse)", () => {
    const channel = section(6);
    for (const text of [
      "DOKUMENTERT PARTIAL", "de TO FØRSTE kritiske og høye varslene per tenant og time", "ca. 45 til 160 min", "44 til 47 min", "136 til 146 min", "Herding, utsatt til hook-pakken (MC13b), PARTIAL", "forkjørsrett til de siste plassene", "fair-share-tak per tenant",
      "Plasser er ikke kanalkall (NF-12", "200 kanalkall mot 40 plasser", "Det finnes ikke et tak på FAKTISKE kanalkall per time", "regnskapsførte plasser", "flere api-instanser gir hver sitt budsjett", "BØR være minst 3", "ikke bevist nødvendig"
    ]) expect(channel, text).toContain(text);
    expect(channel, "påstanden «aldri sulte en annen tenant» gjelder bare første varsel").not.toContain("kan altså aldri sulte en annen tenant");
    expect(channel).not.toContain("må være minst 3");
    // karakteriseringstestene dokumentet peker på finnes (F og H i sink-testen) og er merket som karakterisering, ikke krav
    const sinkTest = read("modules/core/test/wpmc13a-sink-budget.test.ts");
    for (const title of ["NF-12 (DOKUMENTERT oppførsel)", "H (NF-11, DOKUMENTERT PARTIAL)", "NF-14 (S20)"]) expect(sinkTest, title).toContain(title);
    const guard = section(11);
    for (const text of ["`<pakke>/src`", "ops/security/*.mjs", "Eksportlisten per fil", "ENHVER referanse til recorder-klassen", "GR14", "GR15"]) expect(guard, text).toContain(text);
    const header = read("modules/core/test/wpmc13a-structure-guard.test.ts");
    for (const text of ["OMFANG (NF-13)", "<pakke>/src", "ops/security/*.mjs", "PINNED_EXPORTS"]) expect(header, text).toContain(text);
    expect(header, "vakten påstår ikke lenger «alle kildefiler i apps, modules, packages og ops»").not.toMatch(/ALLE kildefiler i apps, modules, packages og ops/);
    for (const id of ["NF-11", "NF-12", "NF-13"]) expect(section(15), id).toContain(id);
    expect(section(14)).toContain("NF-11-tallene");
    expect(section(14)).toContain("Hver sveipkandidat koster claim og defer");
    expect(section(12)).toContain("databasens `now()`");
    // selve forslagene (overskriftene), ikke bare en henvisning til dem fra et annet punkt
    for (const heading of ["- **D-L (NF-11: herding av første-varsel-garantien", "- **Q-forkjørsrett (NF-11):**", "- **Q-kanalkall (NF-12):**"]) expect(section(16), heading).toContain(heading);
    expect(section(16)).toContain("regnskapsførte plasser per time; faktiske kanalkall kan være opptil ca. fem per varsel");
  });
});

describe("dokumentet følger koden", () => {
  it("hver sti i backticks finnes (klammeutvidelse støttes)", () => {
    const paths = [...new Set([...doc.matchAll(/`((?:apps|modules|packages|ops|infra|docs|config)\/[A-Za-z0-9_./{},-]+\.[a-z]+)`/g)].map((m) => m[1] as string))].flatMap(expandBraces);
    expect(paths.length).toBeGreaterThan(20); // sanity: skanneren finner stiene
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
  });

  it("hver `wpmc13a-*`-test dokumentet peker på finnes", () => {
    const names = [...new Set([...doc.matchAll(/`(wpmc13a-[a-z0-9-]+)`/g)].map((m) => m[1] as string))];
    expect(names.length).toBeGreaterThanOrEqual(10);
    expect(names.filter((n) => !findTest(n))).toEqual([]);
  });

  it("nevner ALLE handlinger, kilder, regler, intensjoner, tilstander, årsakskoder, rate-limit-klasser og kanalfeilkoder koden har", () => {
    for (const v of SECURITY_EVENT_ACTIONS) expect(doc, v).toContain(`\`${v}\``);
    for (const v of SECURITY_EVENT_SOURCES) expect(doc, v).toContain(`\`${v}\``);
    for (const v of SECURITY_RULE_IDS) expect(doc, v).toContain(`\`${v}\``);
    for (const v of MINIMUM_RESPONSE_INTENTS) expect(doc, v).toContain(`\`${v}\``);
    for (const v of SECURITY_ALERT_STATES) expect(doc, v).toContain(`\`${v}\``);
    for (const v of SECURITY_ALERT_REASON_CODES) expect(doc, v).toContain(`\`${v}\``);
    for (const v of SECURITY_RATE_LIMIT_CLASSES) expect(doc, v).toContain(`\`${v}\``);
    for (const v of CHANNEL_FAILURE_CODES) expect(doc, v).toContain(`\`${v}\``);
    expect(SECURITY_EVENT_REASONS).toHaveLength(31);
    expect(doc).toContain("`reason` har 31 maskinkoder");
    expect(SECURITY_EVENT_ACTIONS).toHaveLength(20);
    expect(doc).toContain("`action` (20)");
    expect(SECURITY_EVENT_SOURCES).toHaveLength(12);
    expect(doc).toContain("`source` 12 produsenter");
  });

  it("regeltabellen i §4 har én rad per regel, med radnummer, alvorsgulv og ALLE grunnintensjonene som koden har", () => {
    const table = section(4);
    const rows = new Map(table.split("\n").filter((l) => l.startsWith("| ")).map((l) => [/^\| [^|]+\| `([a-z_]+)` \|/.exec(l)?.[1] ?? "", l] as const));
    expect(SECURITY_RULES).toHaveLength(16);
    for (const rule of SECURITY_RULES) {
      const row = rows.get(rule.id);
      expect(row, `rad for ${rule.id}`).toBeDefined();
      const cells = (row as string).split("|").map((c) => c.trim());
      expect(cells[1], `${rule.id}: radnummer`).toBe(rule.plan_row === null ? (rule.id === "rate_limit_repeated_deny" ? "§11.3" : "hjelp") : String(rule.plan_row));
      expect(cells[5], `${rule.id}: alvor`).toBe(rule.severity);
      for (const intent of rule.intents) expect(row, `${rule.id}: ${intent}`).toContain(`\`${intent}\``);
      for (const action of rule.actions) expect(row, `${rule.id}: ${action}`).toContain(`\`${action}\``);
    }
    for (const [id] of rows) if (id !== "") expect(SECURITY_RULES.some((r) => r.id === id), id).toBe(true);
  });

  it("terskel og vindu i regeltabellen er de samme som standardene i koden", () => {
    const table = section(4);
    const expected: Record<string, string> = {
      class_d_repeated_deny: "3 innen 10 min per tenant",
      device_enrollment_burst: "3 innen 60 min per tenant",
      org_switch_burst: "6 innen 10 min per aktør",
      auth_failures: "5 innen 10 min per aktør",
      rate_limit_repeated_deny: "1 innen 60 min per rate-limit-klasse",
      event_flood: "1 innen 60 min per tenant"
    };
    for (const [id, text] of Object.entries(expected)) {
      const row = table.split("\n").find((l) => l.includes(`\`${id}\``)) ?? "";
      expect(row, id).toContain(text);
    }
    expect(read("modules/core/src/security-events/rules.ts")).toMatch(/class_d_repeated_deny: \{ window_ms: 10 \* 60_000, threshold: 3,/);
    expect(read("modules/core/src/security-events/rules.ts")).toMatch(/device_enrollment_burst: \{ window_ms: HOUR_MS, threshold: 3,/);
    expect(read("modules/core/src/security-events/rules.ts")).toMatch(/org_switch_burst: \{ window_ms: 10 \* 60_000, threshold: 6,/);
    expect(read("modules/core/src/security-events/rules.ts")).toMatch(/auth_failures: \{ window_ms: 10 \* 60_000, threshold: 5,/);
  });

  it("rate-limit-standardene og flomtakene i dokumentet er de samme som i koden", () => {
    const windowText = (ms: number): string => (ms === 3_600_000 ? "time" : ms < 120_000 ? `${ms / 1_000} s` : `${ms / 60_000} min`);
    const rl = section(7);
    for (const cls of SECURITY_RATE_LIMIT_CLASSES) {
      const p = DEFAULT_SECURITY_RATE_LIMIT_POLICY[cls];
      expect(rl, cls).toContain(`\`${cls}\` (${p.limit} per ${windowText(p.window_ms)}, ${p.deny_signal_threshold})`);
    }
    const f = DEFAULT_SECURITY_FLOOD_CONFIG;
    expect(f.window_ms).toBe(3_600_000);
    const recorder = section(5);
    expect(recorder).toContain(`tak per handling (${f.per_action_cap} per time) og per tenant (${f.tenant_cap} per time), pluss en reserve på ${f.high_reserve} for høye og en egen reserve på ${f.critical_reserve} for kritiske (hardt tak ${f.tenant_cap + f.high_reserve + f.critical_reserve})`);
    expect(recorder).toContain(`forbi handlings- og tenanttaket til ${f.tenant_cap + f.high_reserve}, kritiske`);
    expect(recorder).toContain(`til ${f.tenant_cap + f.high_reserve + f.critical_reserve}. En flom av høy-alvor-hendelser`);
    expect(recorder).toContain(`høyst ${SECURITY_DELIVERY_MAX_ATTEMPTS} forsøk`);
  });

  it("nevner ALLE avvisningskoder recorderen og tilstandsmaskinen har (en ny kode uten dokumentasjon feiler)", () => {
    const codes = (file: string, typeName: string): string[] => {
      const m = new RegExp(`export type ${typeName} =([^;]+);`).exec(read(file));
      return [...(m?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((x) => x[1] as string);
    };
    const reject = codes("modules/core/src/security-events/store.ts", "SecurityEventRejectCode");
    const transition = codes("modules/core/src/security-events/alerts.ts", "SecurityAlertTransitionCode");
    expect(reject.length).toBeGreaterThanOrEqual(9); // sanity: skanneren finner kodene
    expect(transition.length).toBeGreaterThanOrEqual(7);
    for (const code of [...reject, ...transition]) expect(doc, code).toContain(`\`${code}\``);
  });

  it("leveringsmodellens standarder (§5) og timebudsjettene (§6) i dokumentet er de samme som i koden", () => {
    const d = DEFAULT_SECURITY_DELIVERY_CONFIG;
    const recorder = section(5);
    expect(recorder).toContain(`standard lease ${d.lease_ms / 60_000} minutter`);
    expect(recorder).toContain(`(standard ${d.timeout_ms / 1_000} s)`);
    expect(recorder).toContain(`min(${d.backoff_cap_minutes}, 2^n) minutter`);
    expect(recorder).toContain(`etter ${d.stall_attempts} forsøk eller ${d.stall_after_ms / 60_000} minutter`);
    expect(recorder).toContain(`etter høyst ${d.max_attempts} forsøk eller ${d.stale_after_ms / 3_600_000} timer`);
    const source = read("modules/core/src/security-events/channel.ts");
    const budget = (name: string): number => Number(new RegExp(`boundedBudget\\("${name}", options\\.\\w+, (\\d+),`).exec(source)?.[1]);
    const [base, highReserve, criticalReserve, tenantLow, tenantHigh, tenantCritical, firstCritical, firstHigh, firstPerTenant] = [
      "max_per_hour", "high_reserve_per_hour", "critical_reserve_per_hour", "per_tenant_low_per_hour", "per_tenant_high_per_hour", "per_tenant_critical_per_hour", "first_alert_reserve_critical_per_hour", "first_alert_reserve_high_per_hour",
      "first_alerts_per_tenant_per_hour"
    ].map(budget);
    for (const n of [base, highReserve, criticalReserve, tenantLow, tenantHigh, tenantCritical, firstCritical, firstHigh, firstPerTenant]) expect(Number.isInteger(n), "budsjettstandarden finnes i koden").toBe(true);
    // to tenants kan ikke tømme et tak alene (NF-2c)
    expect(2 * (tenantLow as number)).toBeLessThan(base as number);
    expect(2 * (tenantHigh as number)).toBeLessThan((base as number) + (highReserve as number));
    expect(2 * (tenantCritical as number)).toBeLessThan((base as number) + (highReserve as number) + (criticalReserve as number));
    const channel = section(6);
    expect(channel).toContain(`grunnbudsjett ${base} meldinger per time`);
    expect(channel).toContain(`en reserve på ${highReserve} som kun`);
    expect(channel).toContain(`(tak ${(base as number) + (highReserve as number)})`);
    expect(channel).toContain(`en ekstra reserve på ${criticalReserve} som kun`);
    expect(channel).toContain(`(tak ${(base as number) + (highReserve as number) + (criticalReserve as number)})`);
    expect(channel).toContain(`(${tenantLow} per time for \`low\`/\`medium\`, ${tenantHigh} for \`high\`, ${tenantCritical} for \`critical\`)`);
    expect(channel).toContain(`inntil ${firstCritical} kritiske og ${firstHigh} høye plasser per time`);
    expect(channel).toContain(`høyst ${firstPerTenant} forskjellige varsler av klassen`);
    expect(channel).toContain(`høyst ${firstPerTenant} per tenant og klasse`);
    expect(channel).toContain(`Maks per time er derfor ${(base as number) + (highReserve as number) + (criticalReserve as number)} + ${firstCritical} + ${firstHigh} = ${(base as number) + (highReserve as number) + (criticalReserve as number) + (firstCritical as number) + (firstHigh as number)}`);
  });

  it("dokumenterer ENABLE ALWAYS-konsekvensene (alle seks triggere ved navn), hook-pakkens krav og de DEFERRED/PARTIAL-punktene fra reviewene", () => {
    const deployment = section(9);
    for (const text of ["ENABLE ALWAYS TRIGGER", "tgenabled", "--disable-triggers", "pg_basebackup", "Logisk replikering"]) expect(deployment, text).toContain(text);
    const migration = read("modules/core/src/db/migrations/164_security_event_plane.sql");
    const triggers = [...migration.matchAll(/^CREATE TRIGGER (\w+)/gm)].map((m) => m[1] as string);
    expect(triggers).toHaveLength(6);
    for (const name of triggers) expect(deployment, name).toContain(name);
    const hooks = section(10);
    for (const text of ["boundTenantId", "delivery: \"deferred\"", "SecurityAlertTriageAuthority", "onCapacity", "tenant_mismatch"]) expect(hooks, text).toContain(text);
    expect(hooks).not.toContain("`plane.ack_undelivered`");
    const deferred = section(15);
    for (const id of ["A-I2", "A-I3", "A-I4", "A-I5", "B-INFO3", "B-INFO6", "B-INFO7"]) expect(deferred, id).toContain(id);
    expect(section(15)).toContain("tenant_catalog_truncated");
    expect(section(16)).toContain("guardedFetch");
    for (const id of ["D-E", "D-F", "D-G", "Q-budsjett", "Q-lease"]) expect(section(16), id).toContain(id);
  });

  it("dokumenterer selvtest-kommandoene i skriptet, kanalvariablene og at flagget står i .env.example, compose og service-env", () => {
    const script = read("ops/nas/security-channel-selftest.sh");
    expect(script).toContain("status|send");
    for (const cmd of ["status", "send", "send --confirm send-test"]) expect(doc, cmd).toContain(`ops/nas/security-channel-selftest.sh ${cmd}`);
    for (const env of Object.values(SECURITY_ALERT_CHANNEL_ENV)) {
      expect(doc, env).toContain(`\`${env}\``);
      expect(read(".env.example"), env).toContain(`# ${env}=`);
      expect(read("infra/local/service-env.mjs"), env).toContain(`"${env}"`);
      expect(read("infra/local/docker-compose.yml").match(new RegExp(`${env}: "\\$\\{${env}:-\\}"`, "g")), env).toHaveLength(1);
    }
    expect(read(".env.example")).toContain("# JARVIS_MC_SECEVENTS=true");
    expect(read("infra/local/docker-compose.yml").match(/JARVIS_MC_SECEVENTS: "\$\{JARVIS_MC_SECEVENTS:-\}"/g)).toHaveLength(1);
    expect(read("modules/core/src/db/migrations/164_security_event_plane.sql")).toContain("docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md");
  });

  it("hook-tabellen i §10 dekker hver handling en produsent kan sende (alle unntatt den reserverte), og dokumentet sier at hooks er DEFERRED", () => {
    const hooks = section(10);
    for (const action of SECURITY_EVENT_ACTIONS.filter((a) => !SECURITY_EVENT_RESERVED_ACTIONS.includes(a))) expect(hooks, action).toContain(`\`${action}\``);
    expect(hooks).not.toContain("`plane.flood`");
    expect(hooks).not.toContain("`plane.ack_undelivered`");
    expect(section(15)).toContain("Produsent-hooks");
  });

  it("påstanden «ingen produsent er koblet» er sann: ingen annen kode bruker recorderen eller rate-limit-biblioteket", () => {
    const allowed = new Set(["modules/core/src/index.ts", "apps/api/src/mc-security-events.ts"]);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist") continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) {
          const rel = full.slice(ROOT.length + 1);
          if (rel.startsWith("modules/core/src/security-events/") || allowed.has(rel)) continue;
          if (/\b(SecurityEventRecorder|createSecurityEventRecorder|NoopSecurityEventRecorder|SecurityRateLimiter|denySignalToSecurityEvent|IndependentChannelAlertSink|mcSecurityEventsOrExit|startMcSecurityEvents)\b/.test(stripComments(readFileSync(full, "utf8")))) offenders.push(rel);
        }
      }
    };
    for (const root of ["apps", "modules", "packages"]) for (const pkg of readdirSync(join(ROOT, root))) if (statSync(join(ROOT, root, pkg), { throwIfNoEntry: false })?.isDirectory() && existsSync(join(ROOT, root, pkg, "src"))) walk(join(ROOT, root, pkg, "src"));
    // oppstartsfilen `mc-security-events.ts` er en del av pakken selv; `main.ts` har kun importen og oppstartslinjen (ingen recorder-bruk)
    expect(offenders.sort()).toEqual(["apps/api/src/main.ts"]);
  });

  it("programindeksen har skjerven, og den peker på runbooken", () => {
    const shard = JSON.parse(read("config/program/components/core.security-events.json")) as { owner: { runbook: string }; state_store: { tables: string[]; migrations: string[] } };
    expect(shard.owner.runbook).toBe("docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md");
    expect(shard.state_store.tables).toEqual(["security_alerts", "security_events"]);
    expect(shard.state_store.migrations).toEqual(["164_security_event_plane.sql"]);
  });
});
