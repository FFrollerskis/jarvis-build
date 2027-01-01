import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX4 DOKUMENTVAKT (ren filanalyse, ingen database): runbooken `docs/runbooks/WPSECFIX4_KILL_SWITCH_ROUTES.md` lister HVER rute under sin klasse (§3.1-§3.7) og HVER planlagte kjøring under sin klasse (§4), og registeret
 * `config/security/kill-switch-routes.json` er fasit. Testen feller når en rute/jobb står på feil klasse i runbooken, mangler der, eller står der uten å finnes i registeret, når antallene i teksten er feil, og når kodene runbooken
 * lover til eieren (svarform og loggmelding) ikke lenger finnes i bremsemodulen.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const RUNBOOK = read("docs/runbooks/WPSECFIX4_KILL_SWITCH_ROUTES.md");
const REGISTER = JSON.parse(read("config/security/kill-switch-routes.json")) as { routes: Array<{ route: string; class: string }>; jobs: Array<{ job: string; class: string }> };
const ROUTE_CLASSES = ["effect", "config", "stop", "exempt", "inbound", "guarded", "read"] as const;

/** Teksten i runbooken fra overskriften som starter med `start` til neste overskrift på samme eller høyere nivå. */
function section(start: string): string {
  const at = RUNBOOK.indexOf(start);
  expect(at, `overskrift «${start}» finnes`).toBeGreaterThanOrEqual(0);
  const rest = RUNBOOK.slice(at + start.length);
  const next = rest.search(/\n#{2,3} /);
  return next === -1 ? rest : rest.slice(0, next);
}
const ticked = (text: string): string[] => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
/** Tabellradene (linjer som starter med `|`) i `text` som inneholder `needle`. */
const tableRows = (text: string, needle: string): string[] => text.split("\n").filter((line) => line.startsWith("|") && line.includes(needle));
/** Første tabellrad i `text` som inneholder `needle`; tom streng når ingen finnes. */
const tableRow = (text: string, needle: string): string => tableRows(text, needle)[0] ?? "";

describe("SECFIX4 runbook og register er enige", () => {
  it("hver rute står under SIN klasse i §3 (ingen mangler, ingen ekstra, ingen på feil klasse), og antallet i overskriften stemmer", () => {
    ROUTE_CLASSES.forEach((cls, index) => {
      const heading = `### 3.${index + 1} \`${cls}\``;
      const body = section(heading);
      const expected = REGISTER.routes.filter((r) => r.class === cls).map((r) => r.route.replace(/^POST /, "")).sort();
      const listed = [...new Set(ticked(body).filter((t) => t.startsWith("/")))].sort();
      expect(listed, `${cls}: rutene i runbooken`).toEqual(expected);
      expect(RUNBOOK, `${cls}: antall i overskriften`).toContain(`${heading} (${expected.length})`);
    });
  });

  it("effekt-rutene er NØYAKTIG disse ti, i registeret OG i runbooken (en rute som stille flyttes ut av effect i begge filer feller testen)", () => {
    const EFFECT = [
      "/personal/family/bootstrap", "/personal/family/data-tenant", "/personal/family/delegation/grant", "/personal/family/invitation/accept", "/personal/family/invite", "/personal/family/share/grant",
      "/vision/capture/pending", "/vision/capture/request", "/vision/capture/upload", "/worker/tick"
    ];
    expect(REGISTER.routes.filter((r) => r.class === "effect").map((r) => r.route.replace(/^POST /, "")).sort()).toEqual(EFFECT);
    expect([...new Set(ticked(section("### 3.1 `effect`")).filter((t) => t.startsWith("/")))].sort()).toEqual(EFFECT);
  });

  it("hver planlagt kjøring står på SIN klasse i §4 (radens jobbnavn er nøyaktig registerets for klassen), og antallet i raden stemmer", () => {
    const body = section("## 4. Planlagte kjøringer i api-prosessen");
    const jobNames = new Set(REGISTER.jobs.map((j) => j.job));
    for (const cls of ["effect", "guarded", "config", "stop", "exempt", "read"]) {
      const expected = REGISTER.jobs.filter((j) => j.class === cls).map((j) => j.job).sort();
      const row = body.split("\n").find((line) => line.startsWith(`| \`${cls}\` (`));
      expect(row, `${cls}: rad i §4`).toBeDefined();
      const listed = [...new Set(ticked(row!).filter((t) => jobNames.has(t)))].sort();
      expect(listed, `${cls}: jobbene i runbooken`).toEqual(expected);
      expect(row, `${cls}: antall i raden`).toContain(`| \`${cls}\` (${expected.length}) |`);
    }
  });

  it("totaltallene i runbooken (ruter og jobber) er registerets", () => {
    expect(RUNBOOK).toContain(`${REGISTER.routes.length} ruter, ${REGISTER.jobs.length} jobber`);
    expect(RUNBOOK).toContain(`## 4. Planlagte kjøringer i api-prosessen og worker-containeren (${REGISTER.jobs.length})`);
  });

  it("kodene runbooken lover eieren (svarform og loggmelding) finnes i bremsemodulen, og runbooken sier ikke noe annet", () => {
    const module = read("apps/api/src/kill-switch-brake.ts");
    for (const token of ["effect_blocked", "kill_switch_active", "kill_switch_unreadable", "sweep_skipped_kill_switch", "effect_route_refused_kill_switch", "kill_switch_register_invalid"]) {
      expect(module, `modulen har ${token}`).toContain(token);
      expect(RUNBOOK, `runbooken nevner ${token}`).toContain(token);
    }
    expect(RUNBOOK).toContain("COPY config ./config");
    expect(read("infra/local/api.Dockerfile")).toContain("COPY config ./config");
  });
});

/**
 * ORDLYDSVAKT (omskrevet i SECFIX4b): bremsen gjelder api-prosessen OG worker-containeren (`worker-main.ts`, standard-dreneren av oppgavekøen) for NYE kjøringer og claim; en oppgave som allerede kjører avbrytes ikke
 * (`PARTIAL`). Teksten i registeret og runbooken skal aldri gi inntrykk av at «køen er frosset» generelt, aldri at en kjørende oppgave stoppes, og de jobbene der klassen alene kan villede skal ha forklaringen sin. Ren filanalyse.
 */
interface RegisterText {
  routes: Array<{ route: string; why?: string; enforced_by?: string }>;
  jobs: Array<{ job: string; why?: string; enforced_by?: string }>;
  deferred: Array<{ item: string; status: string; why: string }>;
}
describe("SECFIX4 ordlyd om omfanget: api-prosessen og worker-containeren er bremset for nye kjøringer, kjørende oppgaver er PARTIAL", () => {
  const TEXT = read("config/security/kill-switch-routes.json");
  const REG = JSON.parse(TEXT) as RegisterText;
  const job = (name: string) => REG.jobs.find((j) => j.job === name);
  const route = (name: string) => REG.routes.find((r) => r.route === `POST ${name}`);
  const row = (needle: string): string => RUNBOOK.split("\n").find((line) => line.startsWith("|") && line.includes(needle)) ?? "";

  it("verken registeret eller runbooken sier at oppgavekøen «står frosset» eller at jobbkøer fryses", () => {
    for (const [name, text] of [["registeret", TEXT], ["runbooken", RUNBOOK]] as const) {
      expect(text.match(/st[åa]r frosset|skal st[åa] frosset|fryser jobbk|k[øo]en er frosset|oppgavek[øo](en)? fryses/gi) ?? [], `${name}: villedende frysepåstand`).toEqual([]);
    }
  });

  it("registeret har INGEN DEFERRED-oppføring for worker-main.ts lenger; den sanne resten er «kjørende oppgaver» (PARTIAL), som sier hva som er verifisert, hva som IKKE er stoppet og hva som er NOT VERIFIED", () => {
    expect(REG.deferred.filter((d) => d.item.includes("worker-main.ts")), "ingen oppføring om worker-main.ts").toEqual([]);
    const entry = REG.deferred.find((d) => d.item.startsWith("kjørende oppgaver"));
    expect(entry?.status).toBe("PARTIAL");
    for (const phrase of [
      "Policy Gateway", "kill_switch_active", "IKKE stoppet", "modellkall", "ModelGateway ikke har noen bremsesjekk", "sandkassearbeid", "costExplosionCheck", "NOT VERIFIED", "SYS-INT", "secfix4-running-task-db"
    ]) expect(entry?.why ?? "", phrase).toContain(phrase);
  });

  it("registerraden for executive-drain og /worker/tick sier at hoppet gjelder api-prosessen/api-ruten ALENE og peker på worker-containerens egen oppføring; ingen rad påstår lenger at worker-containeren ikke er bremset", () => {
    expect(job("executive-drain")?.why ?? "").toContain("KUN api-prosessen");
    expect(job("executive-drain")?.why ?? "").toContain("worker-executive-drain");
    expect(route("/worker/tick")?.why ?? "").toContain("KUN denne api-ruten");
    expect(route("/worker/tick")?.why ?? "").toContain("worker-executive-drain");
    expect(REG.jobs.map((j) => j.job), "worker-containerens drenering har en oppføring").toContain("worker-executive-drain");
    expect(TEXT.match(/worker-containeren er (IKKE|ikke) bremset|IKKE bremset i denne pakken/g) ?? [], "villedende påstand om at worker-containeren ikke er bremset").toEqual([]);
  });

  it("runbooken sier det samme i §1 (avsnitt og tabellrad), §2 og §7 (kjørende oppgaver PARTIAL, nødstoppen delvis verifisert og delvis NOT VERIFIED, api-drenering midt i runden DEFERRED)", () => {
    const s1 = section("## 1. Hva var hullet, og hva er bygget");
    expect(s1).toContain("Omfanget er api-prosessen og worker-containeren");
    expect(s1).toContain("tømmer køen hvert 2. sekund");
    expect(s1).toContain("Kjørende oppgaver er IKKE stoppet");
    expect(s1, "ingen rest av den gamle påstanden").not.toContain("IKKE bremset i denne pakken");
    for (const phrase of ["WIRED", "**PARTIAL**", "NYE claim", "avbrytes IKKE", "**NOT VERIFIED**", "**DEFERRED**", "SYS-INT"]) expect(row("Worker-containeren ("), phrase).toContain(phrase);
    expect(section("## 2. Klassene")).toContain("Tabellen gjelder både api-prosessen og worker-containeren");
    const s7 = section("## 7. Kjente hull og tvil");
    const running = tableRow(s7, "kjørende oppgaver: en oppgave workeren allerede har claimet");
    expect(running, "raden om kjørende oppgaver finnes").not.toBe("");
    for (const phrase of [
      "**PARTIAL**", "Bremsen stanser NYE claim", "Policy Gateway", "`kill_switch_active`", "**IKKE stoppet (verifisert i test):** modellkall", "`ModelGateway` har ingen bremsesjekk",
      "**IKKE stoppet (kun kildelesing, ikke testet):**", "**NOT VERIFIED:**", "SYS-INT", "secfix4-running-task-db.test.ts"
    ]) expect(running, phrase).toContain(phrase);
    const cost = tableRow(s7, "(`costExplosionCheck`, slår den durable bryteren på)");
    expect(cost, "raden om nødstoppen finnes").not.toBe("");
    for (const phrase of ["**PARTIAL**", "**NOT VERIFIED**", "ingen ny oppgave", "ingen ny kunnskapssynk", "avbrytes ikke", "over hardgrense (kill switch allerede aktiv)"]) expect(cost, phrase).toContain(phrase);
    const apiDrain = tableRow(s7, "api-prosessens drenering midt i runden");
    expect(apiDrain, "raden om api-dreneringen finnes").not.toBe("");
    for (const phrase of ["**fikset**", "`(mayContinue) => worker.drain(undefined, mayContinue)`", "før hvert nytt claim", "avbrytes ikke"]) expect(apiDrain, phrase).toContain(phrase);
    expect(apiDrain).not.toContain("**DEFERRED**");
  });

  it("påstandene om worker-containeren er sanne i koden: dreneringen bygges av executiveDrainTick med mayContinue, kunnskapssynken får shouldRun, og InProcessWorker.drain tar porten (endres noe av dette, skal runbooken rettes)", () => {
    const workerMain = read("apps/api/src/worker-main.ts");
    expect(workerMain, "dreneringen").toMatch(/executiveDrainTick\(\s*killSwitch,\s*\(mayContinue\) => worker\.drain\(undefined, mayContinue\)/);
    expect(workerMain, "kunnskapssynken").toContain('shouldRun: () => underBrake(killSwitch, "knowledge-sync-runner"');
    expect(workerMain, "worker-main leser ikke registerfilen").not.toContain("loadBrakeRegister");
    expect(read("modules/tasks/src/worker.ts"), "porten i drain").toMatch(/async drain\(limit = 10, mayContinue\?: \(\) => Promise<boolean>\)/);
    expect(read("apps/api/src/main.ts"), "api-dreneringen gir porten videre (raden i §7 er sann)").toContain("executiveDrainTick(killSwitch, (mayContinue) => worker.drain(undefined, mayContinue),");
    expect(section("## 6. Slik verifiserer eieren").includes("7. Worker-containeren (tjenesten `worker`"), "§6 har trinnet for worker-containeren").toBe(true);
  });

  it("jobbene der klassen alene kan villede har forklaringen i registeret OG i runbooken (chat-levering, visjonsvedlikehold, Telegram-poller og /chat som PARTIAL, budsjettvarsel kun i worker)", () => {
    const delivery = job("chat-job-delivery-sweep")?.why ?? "";
    for (const phrase of ["Telegram", "telegram.notify", "FØR varselet sendes", "går tapt"]) expect(delivery, phrase).toContain(phrase);
    const maintenance = job("vision-maintenance-sweep")?.why ?? "";
    for (const phrase of ["embeddings.backfillMissing", "local-hash-v1", "MÅ kjøre"]) expect(maintenance, phrase).toContain(phrase);
    expect(job("telegram-command-poller")?.enforced_by ?? "").toContain("PARTIAL");
    expect(route("/chat")?.enforced_by ?? "").toContain("PARTIAL");
    expect(job("claude-budget-alerts")?.why ?? "").toContain("Startes kun av worker-main.ts");
    expect(job("claude-budget-alerts")?.why ?? "").toContain("IKKE av api-prosessen");
    const s4 = section("## 4. Planlagte kjøringer i api-prosessen");
    for (const phrase of ["`vision-maintenance-sweep` (`stop`)", "`chat-job-delivery-sweep` (`config`)", "`telegram-command-poller` (`guarded`)", "`claude-budget-alerts` (`exempt`)", "KUN av `worker-main.ts`"]) expect(s4, phrase).toContain(phrase);
    expect(row("`/chat` og `telegram-command-poller`: selve modellkallet")).toContain("**PARTIAL**");
  });

  it("retensjonsjobbene (de elleve stop-jobbene) står som et BEVISST valg i §4, med at eieren kan reversere det", () => {
    const s4 = section("## 4. Planlagte kjøringer i api-prosessen");
    expect(s4).toContain("Bevisst valg: retensjonsjobbene kjører under bremsen");
    // WP-JX5a: +`telephony-sweep` (ren utløping/retensjon). WP-CI1a: +`experience-ledger-retention` (sletter utløpte rader): 8 -> 10. WP-JX7a: +`knowledge-gap-sweep` (utløper og sletter kun): 10 -> 11.
    expect(s4).toContain("De elleve `stop`-jobbene");
    expect(s4).toContain("ikke en utadrettet effekt");
    expect(s4).toContain("Eieren kan reversere valget");
    expect(REGISTER.jobs.filter((j) => j.class === "stop")).toHaveLength(11);
  });
});

/**
 * FRISTVAKT (omskrevet i SECFIX4b): lesefristen på bremsen (3 s) og revisjonsfristen for et avslag (2 s) binder avslaget til høyst ca. 5 s, også når alle poolens tilkoblinger er opptatt. Revisjonsraden er best-effort
 * og kan utebli (logglinjen `effect_route_audit_deadline_missed`); den utsatte skrivingen blir stående i poolens kø til en tilkobling frigjøres eller poolens tilkoblingsfrist (standard 30 s) utløper. §1 og §7 skal si det, og teksten
 * skal ikke love en hengende forespørsel «i stedet» uten forbehold. Ren filanalyse.
 */
describe("SECFIX4 lesefristen og revisjonsfristen: runbooken sier hva fristene binder og hva de ikke binder", () => {
  const rows = (): Array<[string, string]> => [
    ["§1 «Fail closed»", tableRow(section("## 1. Hva var hullet, og hva er bygget"), "| Fail closed |")],
    ["§7 «lesefristen på bremsen»", tableRow(section("## 7. Kjente hull og tvil"), "| lesefristen på bremsen (3 sekunder) og revisjonsfristen (2 sekunder) |")]
  ];

  it("både §1-raden «Fail closed» og §7-raden om fristene finnes", () => {
    for (const [name, text] of rows()) expect(text, name).not.toBe("");
  });

  it("begge radene sier at avslaget kommer høyst lesefristen pluss revisjonsfristen (ca. 5 s) uansett om poolen er mettet, at revisjonsraden er best-effort og kan utebli med en navngitt logglinje, og at fail closed gjelder uansett", () => {
    for (const [name, text] of rows()) {
      expect(text, `${name}: revisjonsfristen`).toContain("`BRAKE_AUDIT_DEADLINE_MS`");
      expect(text, `${name}: høyst ca. 5 s`).toContain("høyst ca. 5 s");
      expect(text, `${name}: mettet pool`).toMatch(/uansett om poolen er mettet|også når alle poolens tilkoblinger er opptatt/);
      expect(text, `${name}: logglinjen`).toContain("`effect_route_audit_deadline_missed`");
      expect(text, `${name}: fail closed gjelder uansett`).toContain("fail closed gjelder uansett");
    }
  });

  it("verken §1 eller §7 sier lenger at ventetiden på revisjonsskrivingen er DEFERRED eller at avslaget kan vare til poolens tilkoblingsfrist; §7 sier at revisjonsfristen er fikset og hva som blir igjen (køen)", () => {
    for (const [name, text] of rows()) {
      expect(text, `${name}: ingen rest av forbeholdet`).not.toContain("først når databasens tilkoblingsfrist utløper");
      expect(text, `${name}: ingen rest av forbeholdet`).not.toContain("Å avgrense ventetiden på revisjonsskrivingen");
      expect(text, `${name}: ikke DEFERRED`).not.toContain("**DEFERRED**");
    }
    const s7 = rows()[1]![1];
    for (const phrase of ["**fikset**", "`SECFIX4b`", "poolens kø", "`effect_route_audit_write_failed`", "volum fra avvisninger", "30 s"]) expect(s7, phrase).toContain(phrase);
  });

  it("runbooken lover ingen steder en hengende forespørsel «i stedet» for avslaget", () => {
    expect(RUNBOOK.match(/i stedet for en hengende forespørsel/g) ?? []).toEqual([]);
  });

  it("tallene i teksten er koden: lesefristen er 3 s (BRAKE_READ_TIMEOUT_MS), revisjonsfristen er 2 s (BRAKE_AUDIT_DEADLINE_MS), poolens standard tilkoblingsfrist er 30 s", () => {
    expect(read("apps/api/src/kill-switch-brake.ts")).toContain("export const BRAKE_READ_TIMEOUT_MS = 3000;");
    expect(read("apps/api/src/kill-switch-brake.ts")).toContain("export const BRAKE_AUDIT_DEADLINE_MS = 2000;");
    expect(read("modules/core/src/db/pool.ts")).toContain("export const DB_CONNECT_TIMEOUT_DEFAULT_MS = 30_000;");
    for (const [name, text] of rows()) expect(text, `${name}: 3 s og 2 s`).toMatch(/3 s/);
    expect(rows()[0]![1], "§1: 2 s").toContain("2 s");
    expect(rows()[1]![1], "§7: 2 s").toContain("2 s");
  });

  it("§7 sier at en lesing av bryteren lever høyst lesefristen (avbrytes, tilkoblingen ødelegges, neste spørsmål leser på nytt), ikke at den kan bli stående ulesbar til omstart; tallene er kodens", () => {
    const s7 = rows()[1]![1];
    for (const phrase of ["`BRAKE_READ_ABORT_MS`", "`BRAKE_READ_SERVER_TIMEOUT_MS`", "ødelegges", "neste spørsmål starter en ny lesing", "3 sekunder", "2 sekunder"]) expect(s7, phrase).toContain(phrase);
    expect(s7, "den gamle begrensningen er borte").not.toContain("til prosessen startes på nytt");
    const source = read("apps/api/src/kill-switch-brake.ts");
    expect(source).toContain("export const BRAKE_READ_ABORT_MS = BRAKE_READ_TIMEOUT_MS;");
    expect(source).toContain("export const BRAKE_READ_SERVER_TIMEOUT_MS = 2000;");
  });

  it("forbeholdet er sant i koden: avslaget venter fortsatt på auditRefusal før 503 sendes, men auditRefusal er avgrenset av en frist (Promise.race mot revisjonsfristen, tidtakeren ryddet og unref); endres dette, skal §1 og §7 rettes", () => {
    const source = read("apps/api/src/kill-switch-brake.ts");
    expect(source, "refusal() venter på auditRefusal").toMatch(/await auditRefusal\(brake, identity, reason, key\.slice\(0, 200\)\);/);
    const at = source.indexOf("async function auditRefusal(");
    expect(at, "auditRefusal finnes").toBeGreaterThanOrEqual(0);
    const body = source.slice(at, source.indexOf("\n}\n", at));
    expect(body, "frist-løp").toMatch(/Promise\.race\(\[write, deadline\]\)/);
    expect(body, "fristen leses fra deps eller standarden").toContain("auditDeadlineMs(brake?.auditDeadlineMs)");
    expect(body, "tidtakeren er unref").toContain("timer.unref()");
    expect(body, "tidtakeren ryddes").toContain("clearTimeout(timer)");
    expect(body, "logglinjen").toContain("effect_route_audit_deadline_missed");
  });
});

/**
 * MARKØRVAKT (SECFIX4b): TO hoppemarkører i `last_error` (`skipped_kill_switch`: bremsen var PÅ, `skipped_kill_switch_unreadable`: bremsen kunne ikke leses) som begge betyr «hoppet over, IKKE innhentet», og en jobb
 * som kjørte har ikke nødvendigvis tom `last_error` (`markCompleted` tømmer den ikke; leserne sammenligner mot LISTEN med begge markørene). §4, §6, §7 og §9 skal si det. Ren filanalyse.
 */
describe("SECFIX4 hoppemarkørene: runbooken sier at det er to markører med samme betydning, og at last_error ikke er tom for enhver jobb som kjørte", () => {
  const limitation = (): string => {
    const s4 = section("## 4. Planlagte kjøringer i api-prosessen");
    const at = s4.indexOf("**Kjent begrensning (bevisst)");
    expect(at, "«Kjent begrensning» står i §4").toBeGreaterThanOrEqual(0);
    return s4.slice(at);
  };
  const s7row = (): string => tableRow(section("## 7. Kjente hull og tvil"), "markøren for en hoppet daglig sveip");

  it("§4 sier at leserne sammenligner last_error mot LISTEN med begge markørene, og at en jobb som kjørte etter et feilet forsøk kan ha en gammel last_error", () => {
    const text = limitation();
    for (const phrase of ["sammenligner `last_error` mot LISTEN med begge markørene", "`SKIPPED_KILL_SWITCH_MARKERS`", "aldri mot én av dem", "en gammel `last_error`", "`markCompleted` tømmer den ikke"]) expect(text, phrase).toContain(phrase);
  });

  it("verken §4 eller testtabellen i §9 påstår at en jobb som kjørte har tom last_error", () => {
    expect(RUNBOOK.match(/jobb som kjørte har `last_error` tom/g) ?? [], "§4").toEqual([]);
    expect(RUNBOOK.match(/kjørt dag har tom `last_error`/g) ?? [], "§9").toEqual([]);
  });

  it("§4 sier at det er to markører (bremsen PÅ / bremsen ikke lesbar), at begge betyr hoppet over uten innhenting og uten nytt forsøk, at de to får hver sin tekst, og at den gamle svakheten er fikset i SECFIX4b, ikke lenger DEFERRED", () => {
    const text = limitation();
    for (const phrase of [
      "`skipped_kill_switch`", "`skipped_kill_switch_unreadable`", "Begge markørene betyr det samme for driften: hoppet over, IKKE innhentet", "ingen nytt forsøk", "ingen automatisk innhenting",
      "hoppet over av nødbremsen", "hoppet over fordi nødbremsen ikke kunne leses", "SECFIX4b", "fikset med to markører"
    ]) expect(text, phrase).toContain(phrase);
    expect(text, "svakheten står ikke lenger som åpen").not.toContain("**DEFERRED**");
    expect(text, "den gamle påstanden er borte").not.toContain("skiller IKKE «bremsen er PÅ» fra «bremsen kunne ikke leses»");
    expect(text, "den gamle påstanden er borte").not.toContain("merkelappen kan villede: «hoppet over av nødbremsen» står også");
  });

  it("§7 har en rad som sier at markørene nå er to (fikset i SECFIX4b), at begge betyr hoppet over uten innhenting, og at å kaste ved ulesbar ikke er gjort; raden er ikke lenger DEFERRED", () => {
    const text = s7row();
    expect(text, "raden finnes").not.toBe("");
    for (const phrase of ["**fikset**", "SECFIX4b", "`skipped_kill_switch_unreadable`", "Begge betyr hoppet over uten innhenting og uten nytt forsøk", "IKKE gjort"]) expect(text, phrase).toContain(phrase);
    expect(text).not.toContain("**DEFERRED**");
    expect(text).not.toContain("hygienepakken");
  });

  it("§6 (eierens verifisering) nevner begge markørene i `last_error`, og testtabellen i §9 har radene for markørtestene", () => {
    expect(section("## 6. Slik verifiserer eieren")).toContain("`skipped_kill_switch_unreadable`");
    const s9 = section("## 9. Tester og kommandoer");
    for (const file of ["apps/api/test/secfix4-daily-skip-db.test.ts", "modules/tool-gateway/test/secfix4-scheduler-skip-db.test.ts", "modules/tool-gateway/test/secfix4-scheduler-skip.test.ts"]) {
      const row = tableRow(s9, file);
      expect(row, `${file}: rad`).not.toBe("");
      expect(row, `${file}: nevner den egne markøren`).toMatch(/unreadable|ikke kunne leses|ikke kan leses/);
    }
  });

  it("påstandene er sanne i koden: markCompleted tømmer ikke last_error, og det finnes NØYAKTIG to hoppmarkører (PÅ og ulesbar) som begge står i den frosne listen; endres det, skal §4, §6 og §7 rettes", () => {
    const scheduler = read("modules/tool-gateway/src/scheduler.ts");
    const start = scheduler.indexOf("async markCompleted()");
    expect(start, "markCompleted finnes").toBeGreaterThanOrEqual(0);
    const completed = scheduler.slice(start, scheduler.indexOf("\n  }\n", start)); // selve metodekroppen (ikke kommentaren til neste metode)
    expect(completed, "utsnittet er metoden").toContain("UPDATE scheduler_state SET completed_at = now()");
    expect(completed, "markCompleted rører ikke last_error").not.toContain("last_error");
    expect([...scheduler.matchAll(/"skipped_kill_switch[^"]*"/g)].map((m) => m[0]), "kun to markørtekster").toEqual(['"skipped_kill_switch"', '"skipped_kill_switch_unreadable"']);
    expect(scheduler, "begge markørene står i den frosne listen").toContain("Object.freeze([SKIPPED_KILL_SWITCH_MARKER, SKIPPED_KILL_SWITCH_UNREADABLE_MARKER])");
  });

  it("påstanden «leserne sammenligner mot listen» er sann i koden: ingen leser av last_error i produksjonskoden sammenligner mot den ENE markøren (en leser som bare kjenner «bremsen PÅ» ville tatt en ulesbar dag for en vanlig fullføring)", () => {
    for (const file of [
      "modules/tool-gateway/src/scheduler-health.ts", "modules/incidents/src/producers/scheduler.ts", "apps/api/src/control-center/operations.ts", "apps/api/src/control-center/integration.ts", "apps/api/src/self-model-readers.ts"
    ]) {
      expect(read(file), `${file}: kjenner ikke den enkelte markørkonstanten`).not.toMatch(/\bSKIPPED_KILL_SWITCH_MARKER\b/);
      expect(read(file), `${file}: kjenner ikke markørteksten`).not.toMatch(/skipped_kill_switch(?!_unreadable)/);
    }
    for (const file of ["modules/tool-gateway/src/scheduler-health.ts", "modules/incidents/src/producers/scheduler.ts", "apps/api/src/control-center/operations.ts", "apps/api/src/control-center/integration.ts"]) {
      expect(read(file), `${file}: bruker listen eller vakten`).toMatch(/SKIPPED_KILL_SWITCH_MARKERS|isSkippedKillSwitchMarker/);
    }
  });
});

/**
 * DEFERRED-VAKT (fiksrunde 2, F3): HVER oppføring i registerets `deferred` har en gyldig status, en begrunnelse og en rad i runbook §7 som nevner oppføringen og bærer samme status. Nøkkelordet er teksten i `item` før første kolon
 * («nøkkelord: beskrivelse»). Oppføringene om volum fra avvisninger og selvmodifikasjonens beskyttede stier har i tillegg faste fraser i registeret OG i §7, og påstandene deres er sanne i koden. Ren filanalyse.
 */
describe("SECFIX4 deferred: registeret og §7 følger hverandre", () => {
  const STATUSES = ["DEFERRED", "PARTIAL", "NOT VERIFIED"];
  const DEFERRED = (JSON.parse(read("config/security/kill-switch-routes.json")) as RegisterText).deferred;
  const keywordOf = (item: string): string => item.split(":")[0]!.trim();
  const s7 = (): string => section("## 7. Kjente hull og tvil");
  const entry = (keyword: string) => DEFERRED.find((d) => keywordOf(d.item) === keyword);

  it("registeret har minst tre deferred-oppføringer, og hver har gyldig status, en ikke-tom why og et nøkkelord (teksten før første kolon i item); nøkkelordene er unike", () => {
    expect(DEFERRED.length, "antall deferred-oppføringer").toBeGreaterThanOrEqual(3);
    for (const d of DEFERRED) {
      const label = d.item.slice(0, 50);
      expect(STATUSES, `${label}: status`).toContain(d.status);
      expect(typeof d.why === "string" && d.why.trim().length > 20, `${label}: why`).toBe(true);
      expect(d.item.includes(":"), `${label}: «nøkkelord: beskrivelse»`).toBe(true);
      expect(keywordOf(d.item).length, `${label}: nøkkelord`).toBeGreaterThanOrEqual(8);
    }
    expect(new Set(DEFERRED.map((d) => keywordOf(d.item))).size, "nøkkelordene er unike").toBe(DEFERRED.length);
  });

  it("hver deferred-oppføring har en rad i §7 som nevner nøkkelordet og bærer oppføringens status", () => {
    const rows = s7().split("\n").filter((line) => line.startsWith("|"));
    for (const d of DEFERRED) {
      const key = keywordOf(d.item);
      const matching = rows.filter((row) => row.includes(key));
      expect(matching.length, `§7 har en rad som nevner «${key}»`).toBeGreaterThan(0);
      expect(matching.some((row) => row.includes(d.status)), `§7-raden for «${key}» bærer statusen ${d.status}`).toBe(true);
    }
  });

  it("volum fra avvisninger (DEFERRED) og selvmodifikasjonens beskyttede stier (PARTIAL): faste fraser i registeret OG i §7", () => {
    const PINS = [
      { keyword: "volum fra avvisninger", status: "DEFERRED", phrases: ["SECFIX4b", "ikke av bremsen"] },
      { keyword: "selvmodifikasjonens beskyttede stier", status: "PARTIAL", phrases: ["bevisst E2", "usignert utkast"] }
    ];
    for (const { keyword, status, phrases } of PINS) {
      const found = entry(keyword);
      expect(found, `registeret har «${keyword}»`).toBeDefined();
      expect(found?.status, `${keyword}: status i registeret`).toBe(status);
      const row = tableRow(s7(), keyword);
      expect(row, `§7 har en rad for «${keyword}»`).not.toBe("");
      expect(row, `${keyword}: status i §7`).toContain(`**${status}**`);
      for (const phrase of phrases) {
        expect(`${found?.item ?? ""} ${found?.why ?? ""}`, `${keyword}: «${phrase}» i registeret`).toContain(phrase);
        expect(row, `${keyword}: «${phrase}» i §7`).toContain(phrase);
      }
    }
  });

  it("påstanden om volum er sann i koden: avslaget gir en logglinje og en revisjonsrad (audit_events) i denne modulen", () => {
    const module = read("apps/api/src/kill-switch-brake.ts");
    expect(module).toContain("effect_route_refused_kill_switch");
    expect(module).toMatch(/writeAudit\(client, identity, \{ type: "tool\.denied", decision: "DENY"/);
    expect(read("modules/core/src/services/audit-writer.ts")).toContain("INSERT INTO audit_events");
    expect(`${entry("volum fra avvisninger")?.item ?? ""}`).toContain("audit_events");
  });

  it("påstanden om beskyttede stier er sann nå: registeret og bremsemodulen står i protected_paths, kallepunktene gjør det ikke, og konstitusjonen er et usignert utkast", () => {
    const constitution = JSON.parse(read("config/evolution/constitution.v1.json")) as { issued_by: string; protected_paths: Array<{ kind: string; value: string }> };
    const covered = (path: string): boolean => constitution.protected_paths.some(({ kind, value }) =>
      kind === "prefix" ? path.startsWith(value) : kind === "exact" ? path === value : kind === "suffix" ? path.endsWith(value) : kind === "basename" ? path.split("/").pop() === value : false);
    expect(covered("config/security/kill-switch-routes.json"), "registeret er dekket").toBe(true);
    expect(covered("config/security/"), "katalogen er dekket").toBe(true);
    expect(covered("apps/api/src/kill-switch-brake.ts"), "bremsemodulen er dekket").toBe(true);
    for (const callSite of ["server.ts", "main.ts", "worker-main.ts", "comms-wiring.ts", "owner-ui/routes.ts"]) {
      expect(covered(`apps/api/src/${callSite}`), `kallepunktet ${callSite} er ikke dekket`).toBe(false);
      expect(read(`apps/api/src/${callSite}`), `${callSite} kobler bremsen inn`).toContain("kill-switch-brake.ts");
      expect(`${entry("selvmodifikasjonens beskyttede stier")?.why ?? ""}`, `${callSite} nevnt i registeret`).toContain(callSite);
    }
    expect(constitution.issued_by, "konstitusjonen er et usignert utkast").toMatch(/^UNSIGNED-DRAFT/);
  });
});

/**
 * TESTTABELLVAKT (fiksrunde 2, F4): §9 lister HVER `secfix4-*`-testfil (en ny testfil uten rad feller testen), og raden for stiformtesten sier hva den viser. Ren filanalyse.
 */
describe("SECFIX4 §9 lister hver secfix4-testfil", () => {
  const s9 = (): string => section("## 9. Tester og kommandoer");

  it("hver secfix4-testfil i apps/api/test, modules/tool-gateway/test, modules/incidents/test, modules/knowledge/test og modules/tasks/test har en rad i §9-tabellen", () => {
    let found = 0;
    for (const dir of ["apps/api/test", "modules/tool-gateway/test", "modules/incidents/test", "modules/knowledge/test", "modules/tasks/test"]) {
      for (const file of readdirSync(join(ROOT, dir)).filter((f) => /^secfix4-.*\.test\.ts$/.test(f))) {
        found += 1;
        expect(tableRow(s9(), `${dir}/${file}`), `§9 lister ${dir}/${file}`).not.toBe("");
      }
    }
    expect(found, "antall secfix4-testfiler").toBeGreaterThanOrEqual(20);
  });

  it("SECFIX4b: de fem testfilene for worker-bremsen (porter, vakt, databasetester) står i §9 med hva de viser", () => {
    for (const [file, phrases] of [
      ["modules/knowledge/test/secfix4-sync-runner-gate.test.ts", ["`shouldRun`", "fail closed", "`held_back`"]],
      ["modules/tasks/test/secfix4-drain-gate.test.ts", ["FØR hvert claim", "avbrytes ikke"]],
      ["apps/api/test/secfix4-worker-register-guard.test.ts", ["`worker-main.ts`", "atferdstest", "`exempt`"]],
      ["apps/api/test/secfix4-worker-brake-db.test.ts", ["ULESBAR", "midt i en runde", "`exempt`"]],
      ["apps/api/test/secfix4-running-task-db.test.ts", ["`costExplosionCheck`", "IKKE stoppet"]]
    ] as const) {
      const row = tableRow(s9(), file);
      expect(row, `${file}: rad`).not.toBe("");
      for (const phrase of phrases) expect(row, `${file}: ${phrase}`).toContain(phrase);
    }
  });

  it("raden for stiformtesten sier at registeroppslaget bruker den normaliserte stien, at en stopp-rute ikke utestenges av ikke-kanoniske former, og at en effekt-rute ikke slipper gjennom dem", () => {
    const row = tableRow(s9(), "apps/api/test/secfix4-registry-path-forms.test.ts");
    for (const phrase of ["normaliserte sti", "ikke-kanoniske", "`stop`", "`effect`"]) expect(row, phrase).toContain(phrase);
  });
});

/**
 * GENERELLE FORBEHOLD (fiksrunde 2, F6): tre punkter uten kodeendring som §7 skal si rett ut. (a) Vakten er en naiv kildeskanning (§5 sier hva den ikke ser; §7 peker dit). (b) En jobb som kan hoppes over må vurderes mot markøren før den tas inn i
 * vedlikeholdsplanens dekningsliste (EV-19; latent: i dag står kun `guarded`-jobber der). (c) Eierens egne feilsvar på en `config`-rute bærer markøren (bevisst avveining; atferden er låst av `secfix4-multiplexed-brake.test.ts`).
 * Ren filanalyse; kodepåstandene sjekkes mot kilden og feller testen når de ikke lenger stemmer.
 */
describe("SECFIX4 F6: tre generelle forbehold står i §7", () => {
  const s7 = (): string => section("## 7. Kjente hull og tvil");

  it("(a) vakten er en naiv kildeskanning: §7 sier det og peker på §5, som sier hva den ikke ser, og vakttesten sier det samme om seg selv", () => {
    const row = tableRow(s7(), "er en naiv kildeskanning");
    expect(row, "raden finnes").not.toBe("");
    for (const phrase of ["`secfix4-register-guard`", "**PARTIAL**", "ikke en bevisst omgåelse", "§5"]) expect(row, phrase).toContain(phrase);
    const s5 = section("## 5. Slik holdes registeret riktig");
    for (const phrase of ["ikke et bevis mot en bevisst omgåelse", "fanges IKKE", "**PARTIAL**"]) expect(s5, `§5: ${phrase}`).toContain(phrase);
    expect(read("apps/api/test/secfix4-register-guard.test.ts"), "vakttesten om seg selv").toContain("fanges IKKE av denne naive vakten");
  });

  it("(b) en jobb som kan hoppes over må vurderes mot markøren før den tas inn i vedlikeholdsplanens dekningsliste (EV-19): raden er DEFERRED og latent, og sier hva som står der i dag", () => {
    const row = tableRow(s7(), "vedlikeholdsplanens dekningsliste (EV-19)");
    expect(row, "raden finnes").not.toBe("");
    for (const phrase of ["**DEFERRED**", "latent", "`MAINTENANCE_COVERAGE`", "`apps/api/src/evolution-source.ts`", "`completed_at`", "kun `guarded`-jobber", "`connector-health-sweep`", "`daily-brief`", "vurderes mot markøren"]) expect(row, phrase).toContain(phrase);
  });

  it("(b) sant i koden: dekningslisten har i dag KUN de to `guarded`-jobbene, og vedlikeholdsplanen leser completed_at uten å se på last_error eller markøren (endres noe av dette, skal §4 og raden rettes eller fjernes)", () => {
    const source = read("apps/api/src/evolution-source.ts");
    const start = source.indexOf("export const MAINTENANCE_COVERAGE");
    expect(start, "MAINTENANCE_COVERAGE finnes").toBeGreaterThanOrEqual(0);
    const jobs = [...new Set([...source.slice(start, source.indexOf("\n};", start)).matchAll(/by: "scheduler", job: "([a-z0-9-]+)"/g)].map((m) => m[1]!))].sort();
    expect(jobs, "planlagte jobber i dekningslisten").toEqual(["connector-health-sweep", "daily-brief"]);
    for (const job of jobs) expect(REGISTER.jobs.find((j) => j.job === job)?.class, `${job} er guarded i registeret`).toBe("guarded");
    const at = source.indexOf("export async function maintenanceSection(");
    expect(at, "maintenanceSection finnes").toBeGreaterThanOrEqual(0);
    const body = source.slice(at, source.indexOf("\n}\n", at)); // selve funksjonen
    expect(body, "utsnittet er funksjonen").toContain("max(completed_at)");
    expect(body, "leser ikke last_error").not.toContain("last_error");
    expect(body, "kjenner ikke markøren").not.toContain("skipped_kill_switch");
  });

  it("(c) eierens egne feilsvar på en config-rute bærer markøren: §7 sier at det er en bevisst avveining, et hint og ikke en feilkode, og at en annen enn eieren aldri får den; §2 og §9 stemmer", () => {
    const row = tableRow(s7(), "eierens egne feilsvar");
    expect(row, "raden finnes").not.toBe("");
    for (const phrase of ["`config`", "bevisst avveining", "også et feilsvar", "403 `step_up_required`", "et hint", "ikke en feilkode", "en annen enn eieren", "aldri markøren"]) expect(row, phrase).toContain(phrase);
    expect(section("## 2. Klassene og hva som skjer når bremsen er PÅ"), "§2 sier at markøren også legges på feilsvar").toContain("(også feilsvar)");
    expect(tableRow(section("## 9. Tester og kommandoer"), "apps/api/test/secfix4-multiplexed-brake.test.ts"), "§9-raden for testen som låser atferden").toContain("eierens egne feilsvar");
  });
});
