import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX4b VAKTTEST (ren kildeanalyse, ingen database): worker-containeren (`apps/api/src/worker-main.ts`) er STANDARD-dreneren av den utførende oppgavekøen. Samme strenghet som `secfix4-register-guard` har mot api-kilden:
 *  - HVER tidtaker/løper worker-main selv setter i gang (`setInterval`, `setTimeout`, `startXxx(`, `X.start()`, `new DailyScheduler(`, `installXxx(`) er festet her og har en registeroppføring med riktig klasse, art og fil. En NY tidtaker i worker-main
 *    feller vakten til den er klassifisert (ingen tom tillatt-liste: tabellen under ER den fulle listen, og hver rad sjekkes mot registeret og omvendt),
 *  - HVER `effect`-oppføring der har `executiveDrainTick`/`underBrake` synlig i selve kallet (tekstvakt) OG en atferdstest (`secfix4-worker-brake-db.test.ts`, titler `[<jobb>] ...`),
 *  - HVER `exempt`-løper står UTEN bremse i kallet og har en test som viser at den fortsetter med bryteren PÅ,
 *  - recurring `setInterval` INNE i moduler (`modules/<modul>/src`, utenom `testing/`) er festet per fil og knyttet til en registerjobb (en ny tidtaker i en modul feller vakten til den er vurdert).
 * Vakten er en NAIV kildeskanning (CI-port mot uaktsomhet, ikke et bevis mot en bevisst omgåelse; runbook §5). Atferden i den ekte worker-prosessen (startet mot Postgres) står i `secfix4-worker-process-db.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
/** Kode uten kommentarer: hele kommentarlinjer (`//`, `/*`, ` *`) og innlinje-blokkommentarer, slik at omtale i kommentarer aldri teller som kode. */
const code = (rel: string): string => read(rel).split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");

/** Teksten fra `(` ved `open` til den matchende `)` (anførselstegn respekteres). Tom streng hvis parentesene ikke balanserer. */
function balanced(src: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < src.length; i += 1) {
    const ch = src.charAt(i);
    if (quote !== null) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return "";
}
/** Alle kall `name(...)` (ikke et medlem av noe annet, ikke en definisjon): teksten fra og med parentesen. */
function callsOf(src: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<![A-Za-z0-9_$.])${name}\\(`, "g");
  for (const m of src.matchAll(re)) {
    const before = src.slice(Math.max(0, (m.index ?? 0) - 9), m.index ?? 0);
    if (/function\s*$/.test(before)) continue;
    out.push(balanced(src, (m.index ?? 0) + name.length));
  }
  return out;
}
/** Alle kall `receiver.method(...)`. */
function methodCalls(src: string, receiver: string, method: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<![A-Za-z0-9_$.])${receiver}\\.${method}\\(`, "g");
  for (const m of src.matchAll(re)) out.push(balanced(src, (m.index ?? 0) + receiver.length + 1 + method.length));
  return out;
}

const WORKER = "apps/api/src/worker-main.ts";
const SRC = code(WORKER);
interface JobEntry { job: string; kind: string; class: string; gate?: string; file: string; why: string }
interface DeferredEntry { item: string; status: string; why: string }
const REGISTER = JSON.parse(read("config/security/kill-switch-routes.json")) as { jobs: JobEntry[]; deferred: DeferredEntry[]; purpose: string };
const job = (name: string): JobEntry | undefined => REGISTER.jobs.find((j) => j.job === name);

const intervalCalls = callsOf(SRC, "setInterval");
interface Site {
  /** Kort navn på stedet i worker-main. */
  id: string;
  /** Registerjobben stedet hører til. */
  job: string;
  cls: "effect" | "exempt" | "config";
  kind: "interval" | "starter";
  /** Filen registeroppføringen peker på (worker-main selv, eller filen som eier tidtakeren når den deles med api). */
  file: string;
  /** Kallene i worker-main som utgjør dette stedet (hvert sted skal ha nøyaktig ÉTT kall). */
  calls: string[];
}
/** HELE listen over det worker-main setter i gang. Ingen annen tidtaker/løper er tillatt uten en rad her OG en registeroppføring. */
const SITES: Site[] = [
  { id: "drenering av oppgavekøen (setInterval)", job: "worker-executive-drain", cls: "effect", kind: "interval", file: WORKER, calls: intervalCalls.filter((c) => /\.drain\(|executiveDrainTick\(/.test(c)) },
  { id: "vakthundens tikk (setInterval)", job: "worker-watchdog-tick", cls: "exempt", kind: "interval", file: WORKER, calls: intervalCalls.filter((c) => /\bwatchdog\s*\.tick\(\)/.test(c)) },
  { id: "vakthundens hjerteslag (startWatchdogHeartbeat)", job: "worker-watchdog-heartbeat", cls: "exempt", kind: "starter", file: WORKER, calls: callsOf(SRC, "startWatchdogHeartbeat") },
  { id: "kostnadsvarsel (startClaudeBudgetAlerts)", job: "claude-budget-alerts", cls: "exempt", kind: "interval", file: "apps/api/src/claude-budget-surfaces.ts", calls: callsOf(SRC, "startClaudeBudgetAlerts") },
  { id: "worker-registerets hjerteslag (startWorkerRegistry)", job: "worker-registry-heartbeat", cls: "exempt", kind: "interval", file: "apps/api/src/worker-registry-wiring.ts", calls: callsOf(SRC, "startWorkerRegistry") },
  { id: "hendelseskø for tilkoblinger (connections.start)", job: "connections-event-queue", cls: "config", kind: "starter", file: "apps/api/src/main.ts", calls: methodCalls(SRC, "connections", "start") },
  { id: "kunnskapssynk-løperen (knowledgeSyncRunner.start)", job: "knowledge-sync-runner", cls: "effect", kind: "starter", file: WORKER, calls: methodCalls(SRC, "knowledgeSyncRunner", "start") }
];
const EFFECT_TEST_FILE = "apps/api/test/secfix4-worker-brake-db.test.ts";

describe("SECFIX4b worker-main: hver tidtaker/løper er festet og klassifisert", () => {
  it("worker-main har nøyaktig disse tidtakerne: 2 x setInterval, ingen setTimeout/setImmediate/queueMicrotask/DailyScheduler/process.on, og startXxx-/X.start()-kall er de som står i tabellen", () => {
    expect(SRC.length, "worker-main.ts er lest").toBeGreaterThan(1000);
    expect(intervalCalls.length, "setInterval-kall").toBe(2);
    expect((SRC.match(/\bsetInterval\b/g) ?? []).length, "alle referanser til setInterval (også alias) er de to kallene").toBe(2);
    for (const forbidden of [/\bsetTimeout\b/, /\bsetImmediate\b/, /\bqueueMicrotask\b/, /new DailyScheduler\(/, /\bprocess\.(on|once)\(/]) expect(SRC, String(forbidden)).not.toMatch(forbidden);
    const starters = [...new Set([...SRC.matchAll(/(?<![A-Za-z0-9_$.])(start[A-Z][A-Za-z0-9]*)\(/g)].map((m) => m[1] as string))].sort();
    expect(starters).toEqual(["startClaudeBudgetAlerts", "startWatchdogHeartbeat", "startWorkerRegistry"]);
    const receivers = [...SRC.matchAll(/(?<![A-Za-z0-9_$.])([A-Za-z_$][A-Za-z0-9_$]*)\.start\(/g)].map((m) => m[1] as string).sort(); // også start() med argumenter
    expect(receivers).toEqual(["connections", "knowledgeSyncRunner"]);
  });

  it("hvert sted i tabellen har nøyaktig ÉTT kall i worker-main, og hvert setInterval-kall forklares av nøyaktig ett sted (ingen uforklart tidtaker)", () => {
    for (const site of SITES) expect(site.calls.length, site.id).toBe(1);
    const claimed = SITES.filter((s) => s.kind === "interval" && s.file === WORKER).flatMap((s) => s.calls);
    expect(claimed.length, "setInterval-stedene").toBe(2);
    for (const call of intervalCalls) expect(claimed.filter((c) => c === call).length, `uforklart setInterval: ${call.slice(0, 80)}`).toBe(1);
  });

  it("signalhåndtererne installJobModelRelayDrain, installPolicyAuditDrain og installWorkerRegistryDrain er de eneste installXxx-kallene, og alle er avslutningshåndterere (registerSignalDrain), ikke løpere", () => {
    const installs = [...new Set([...SRC.matchAll(/(?<![A-Za-z0-9_$.])(install[A-Z][A-Za-z0-9]*)\(/g)].map((m) => m[1] as string))].sort();
    expect(installs).toEqual(["installJobModelRelayDrain", "installPolicyAuditDrain", "installWorkerRegistryDrain"]);
    const relay = code("apps/api/src/job-model-relay.ts");
    const relayBody = relay.slice(relay.indexOf("export function installJobModelRelayDrain("));
    expect(relayBody.slice(0, relayBody.indexOf("\n}\n"))).toContain("registerSignalDrain(");
    const audit = code("modules/core/src/services/policy-audit-sink.ts");
    const auditBody = audit.slice(audit.indexOf("export function installPolicyAuditDrain("));
    expect(auditBody.slice(0, auditBody.indexOf("\n}\n"))).toContain("registerSignalDrain(");
    const registry = code("apps/api/src/worker-registry-wiring.ts");
    const registryBody = registry.slice(registry.indexOf("export function installWorkerRegistryDrain("));
    expect(registryBody.slice(0, registryBody.indexOf("\n}\n"))).toContain("registerSignalDrain(");
  });

  it("HVER rad i tabellen står i registeret med riktig klasse, art og fil (effect har gate underBrake; ingen annen klasse har gate)", () => {
    for (const site of SITES) {
      const entry = job(site.job);
      expect(entry, `${site.job}: registeroppføring`).toBeDefined();
      expect(entry?.class, `${site.job}: klasse`).toBe(site.cls);
      expect(entry?.kind, `${site.job}: art`).toBe(site.kind);
      expect(entry?.file, `${site.job}: fil`).toBe(site.file);
      expect(existsSync(join(ROOT, entry?.file ?? "mangler")), `${site.job}: filen finnes`).toBe(true);
      if (site.cls === "effect") expect(entry?.gate, `${site.job}: gate`).toBe("underBrake");
      else expect(entry?.gate, `${site.job}: ingen gate`).toBeUndefined();
      expect((entry?.why ?? "").length, `${site.job}: begrunnelse`).toBeGreaterThanOrEqual(40);
    }
  });

  it("omvendt: HVER registeroppføring med fil = worker-main står i tabellen (en stale eller uvurdert oppføring feller testen), og tabellen har ingen duplikate jobber", () => {
    expect(REGISTER.jobs.filter((j) => j.file === WORKER).map((j) => j.job).sort()).toEqual(SITES.filter((s) => s.file === WORKER).map((s) => s.job).sort());
    expect(new Set(SITES.map((s) => s.job)).size).toBe(SITES.length);
  });

  it("klassene er som lead har bestemt: oppgave-dreneren og kunnskapssynken er effect; vakthund-tikk, vakthund-hjerteslag, kostnadsvarsel og worker-registerets hjerteslag er exempt; hendelseskøen for tilkoblinger er config", () => {
    const byClass = (cls: string): string[] => SITES.filter((s) => s.cls === cls).map((s) => s.job).sort();
    expect(byClass("effect")).toEqual(["knowledge-sync-runner", "worker-executive-drain"]);
    expect(byClass("exempt")).toEqual(["claude-budget-alerts", "worker-registry-heartbeat", "worker-watchdog-heartbeat", "worker-watchdog-tick"]);
    expect(byClass("config")).toEqual(["connections-event-queue"]);
  });
});

describe("SECFIX4b worker-main: effekt-løperne står under bremsen i selve kallet (tekstvakt)", () => {
  it("dreneringen: setInterval(executiveDrainTick(killSwitch, ...), 2_000) - den DELTE bryteren, og dreneren får porten mayContinue; en bar `worker.drain()` i intervallet er forbudt", () => {
    const [call] = SITES[0]!.calls as [string];
    expect(call, "setInterval gis executiveDrainTick med den delte bryteren").toMatch(/^\(\s*executiveDrainTick\(\s*killSwitch\s*,/);
    expect(call, "mayContinue gis videre til drain").toMatch(/\(\s*mayContinue\s*\)\s*=>\s*worker\.drain\(\s*undefined\s*,\s*mayContinue\s*\)/);
    expect(call, "intervallet er 2 sekunder").toMatch(/,\s*2_000\s*\)$/);
    expect(call, "feilbehandleren finnes (drain_error)").toContain('"drain_error"');
    expect(SRC, "ingen bar drain i et intervall utenfor executiveDrainTick").not.toMatch(/setInterval\(\s*\(\)\s*=>[^;]*\bworker\s*\.drain\(/);
    expect(SRC, "executiveDrainTick og underBrake er importert fra bremsemodulen").toMatch(/import\s*\{[^}]*\bexecutiveDrainTick\b[^}]*\}\s*from\s*"\.\/kill-switch-brake\.ts"/);
  });

  it("dreneren brukes NØYAKTIG ett sted: ett worker.drain/tick i hele worker-main (det inne i executiveDrainTick), og ingen omvei (worker[...] eller utpakking)", () => {
    const uses = [...SRC.matchAll(/(?<![A-Za-z0-9_$.])worker\s*\??\.\s*(drain|tick)\b/g)].map((m) => m[1] as string);
    expect(uses, "et kall utenfor bremsen (for eksempel `void worker.drain()` ved oppstart) feller testen").toEqual(["drain"]);
    expect(SRC).not.toMatch(/(?<![A-Za-z0-9_$.])worker\s*\??\.?\s*\[/);
    expect(SRC).not.toMatch(/\}\s*=\s*worker\b(?!\s*\.)/);
  });

  it("kunnskapssynken: new KnowledgeSyncRunner({... shouldRun: () => underBrake(killSwitch, \"knowledge-sync-runner\", ...) ...}) - den DELTE bryteren, jobbnavnet i registeret og den demte loggen; nøyaktig én løper, og start() kalles på den", () => {
    expect([...SRC.matchAll(/new KnowledgeSyncRunner\(/g)].length, "nøyaktig én løper bygges").toBe(1);
    const at = SRC.indexOf("new KnowledgeSyncRunner(");
    const call = balanced(SRC, at + "new KnowledgeSyncRunner".length);
    // Svaret fra underBrake returneres DIREKTE: `(?=...)` krever at egenskapen slutter der (ingen `.then(() => true)`, `|| true` eller annen omskriving etter kallet).
    expect(call, "porten shouldRun er satt og gir underBrake sitt svar uendret").toMatch(/shouldRun\s*:\s*\(\)\s*=>\s*underBrake\(\s*killSwitch\s*,\s*"knowledge-sync-runner"\s*,\s*async\s*\(\)\s*=>\s*undefined\s*,\s*\{\s*logEveryMs\s*:\s*[A-Z_0-9]+\s*\}\s*\)\s*(?=[,}])/);
    expect([...call.matchAll(/\bshouldRun\b/g)].length, "shouldRun settes nøyaktig én gang").toBe(1);
    expect(SRC, "løperen er den som startes").toMatch(/const knowledgeSyncRunner\s*=\s*new KnowledgeSyncRunner\(/);
    expect(SRC, "underBrake er importert fra bremsemodulen").toMatch(/import\s*\{[^}]*\bunderBrake\b[^}]*\}\s*from\s*"\.\/kill-switch-brake\.ts"/);
  });

  it("HVER effekt-oppføring der har en atferdstest med titlene [jobb] PÅ / AV / ULESBAR / tar igjen (en effekt-løper uten atferdsbevis feller vakten)", () => {
    const text = read(EFFECT_TEST_FILE);
    for (const site of SITES.filter((s) => s.cls === "effect")) {
      for (const situation of ["PÅ", "AV", "ULESBAR", "tar igjen"]) {
        expect(text, `${site.job}: atferdstest «[${site.job}] ${situation}»`).toMatch(new RegExp(`\\bit\\(\\s*[\`"']\\[${site.job}\\] ${situation}[: ]`));
      }
    }
  });
});

describe("SECFIX4b worker-main: exempt-løperne står UTEN bremse og fortsetter med bryteren PÅ", () => {
  const exempt = SITES.filter((s) => s.cls === "exempt");

  it("ingen exempt-løper har underBrake, executiveDrainTick, killSwitch eller shouldRun i sitt kall (en feilaktig bremset løper feller vakten)", () => {
    expect(exempt.length).toBe(4);
    for (const site of exempt) {
      const [call] = site.calls as [string];
      expect(call, `${site.job}: kall`).not.toBe("");
      for (const word of ["underBrake", "executiveDrainTick", "killSwitch", "shouldRun", "isActiveDurable"]) expect(call, `${site.job}: «${word}» i kallet`).not.toContain(word);
    }
  });

  it("HVER exempt-løper har en atferdstest med tittelen [jobb] fortsetter med bremsen PÅ", () => {
    const text = read(EFFECT_TEST_FILE);
    for (const site of exempt) expect(text, `${site.job}: atferdstest`).toMatch(new RegExp(`\\bit\\(\\s*[\`"']\\[${site.job}\\] fortsetter med bremsen PÅ[: ]`));
  });

  it("hver exempt-oppføring har en reell begrunnelse som sier at den må fortsette (stillhet er alarmen / overvåking / oversikt)", () => {
    for (const site of exempt) expect(job(site.job)?.why ?? "", site.job).toMatch(/må (fortsette|virke)|stillhet er alarmen|må ikke stoppes/i);
  });
});

describe("SECFIX4b register: deferred-teksten om worker-main er erstattet av en sann rest", () => {
  it("ingen deferred-oppføring sier lenger at worker-containeren er «IKKE bremset» eller peker på SECFIX4b som en åpen oppfølging for dreneren", () => {
    for (const d of REGISTER.deferred) {
      expect(`${d.item} ${d.why}`, d.item.slice(0, 40)).not.toMatch(/tømmer køen hvert 2\. sekund uten bremse|IKKE bremset i denne pakken/);
      expect(d.item.startsWith("apps/api/src/worker-main.ts"), d.item.slice(0, 40)).toBe(false);
    }
  });

  it("den sanne resten står der som PARTIAL: oppgaver som allerede kjører når bryteren slås på (modellkall og sandkassearbeid stoppes ikke), med NOT VERIFIED på det som ikke er bevist", () => {
    const rest = REGISTER.deferred.find((d) => d.item.startsWith("kjørende oppgaver"));
    expect(rest, "oppføringen «kjørende oppgaver: ...»").toBeDefined();
    expect(rest?.status).toBe("PARTIAL");
    for (const phrase of ["modellkall", "sandkassearbeid", "NOT VERIFIED", "costExplosionCheck", "Policy Gateway"]) expect(rest?.why ?? "", phrase).toContain(phrase);
  });

  it("purpose-teksten sier at registeret dekker api-prosessen OG worker-containeren", () => {
    expect(REGISTER.purpose).toMatch(/worker/i);
    expect(REGISTER.purpose).toContain("secfix4-worker-register-guard");
  });
});

/**
 * Recurring `setInterval` INNE i moduler. Vakten over ser bare worker-mains egen tekst; her festes ALLE `setInterval`-referanser i `modules/<modul>/src` (`.ts`, utenom `testing/`) per fil og knyttes til registerjobben(e) som dekker dem.
 * En ny tidtaker i en modul feller testen til den er vurdert (jobb i registeret, eller en bevisst begrunnelse som infrastruktur). `[]` = infrastruktur uten egen registerjobb (begrunnelse i kommentaren).
 */
describe("SECFIX4b moduler: recurring setInterval i modules/*/src er festet og knyttet til en registerjobb", () => {
  const MODULE_TIMERS: Record<string, { refs: number; jobs: string[] }> = {
    "modules/comms/src/retention.ts": { refs: 1, jobs: ["comms-retention-sweep"] }, // api (startRetentionSweep)
    "modules/core/src/connections/invalidation.ts": { refs: 1, jobs: ["connections-event-queue"] }, // api og worker (connections.start)
    "modules/core/src/org-runtime/sweep-registry.ts": { refs: 1, jobs: [] }, // ingen tidtaker: ordet «setInterval» står i beskrivelsesteksten `indirect_via` for vision-maintenance-sweep
    "modules/knowledge/src/sync-runner.ts": { refs: 2, jobs: ["knowledge-sync-runner"] }, // worker (knowledgeSyncRunner.start): én type-referanse og ett kall
    "modules/situations/src/signal-runner.ts": { refs: 1, jobs: ["situation-signals"] }, // api
    "modules/tasks/src/worker.ts": { refs: 1, jobs: [] }, // infrastruktur: lease-hjerteslag for ÉN claimet oppgave inne i tick(); tick() nås kun via dreneringen (worker-executive-drain) eller dev-ruten /worker/tick
    "modules/tool-gateway/src/live-transports.ts": { refs: 1, jobs: ["telegram-command-poller"] }, // api
    "modules/tool-gateway/src/scheduler.ts": { refs: 2, jobs: ["daily-brief"] } // DailyScheduler: api (alle `daily`-jobbene i registeret); én type-referanse og ett kall
  };
  const walk = (dir: string, out: string[]): void => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== "testing" && entry.name !== "node_modules") walk(rel, out); }
      else if (rel.endsWith(".ts")) out.push(rel);
    }
  };
  const found = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const mod of readdirSync(join(ROOT, "modules"), { withFileTypes: true })) {
      if (!mod.isDirectory() || !existsSync(join(ROOT, "modules", mod.name, "src"))) continue;
      const files: string[] = [];
      walk(`modules/${mod.name}/src`, files);
      for (const rel of files) {
        const n = (code(rel).match(/\bsetInterval\b/g) ?? []).length;
        if (n > 0) out[rel] = n;
      }
    }
    return out;
  };

  it("antall setInterval-referanser per modulfil er festet - en ny tidtaker i en modul, også i en NY fil, feller testen til den er klassifisert", () => {
    expect(found()).toEqual(Object.fromEntries(Object.entries(MODULE_TIMERS).map(([file, v]) => [file, v.refs])));
  });

  it("hver modultidtaker er knyttet til registerjobber som finnes (ingen oppdiktet jobb)", () => {
    for (const [file, v] of Object.entries(MODULE_TIMERS)) for (const name of v.jobs) expect(job(name), `${file}: ${name}`).toBeDefined();
  });
});
