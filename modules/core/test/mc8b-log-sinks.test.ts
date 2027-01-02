import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rawCountsByFile, scanConsoleInSource, scanConsoleSites } from "./support/mc8b-console-scan.ts";
import { ROOT } from "./support/mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA5): VAKT FOR LOGGSINKENE (`config/security/log-sink-baseline.json`). SEC2-baselinen dekker kun lagring i tabeller; `console.*` er en sink uten tabellvern. Denne vakten teller kall som skriver ut feiltekst
 * (`.message`/`.stack`/feilobjekt) uten en redigerer, per fil, og FRYSER dagens funn som DEFERRED: tallet kan bare gå ned. En NY fil med et slikt kall, eller en fil med flere enn før, feller testen. En fil med FÆRRE enn
 * baselinen feller den også (taket skal være lik det faktiske antallet, så en senket terskel ikke kan stå ubrukt). Tallet i testkoden under (`RAW_CEILING`) er pinnet her, ikke i JSON, så en heving er en synlig endring.
 * Klassifiseringen er en snubletråd (formen på uttrykkene), ikke et bevis; det dynamiske beviset står i `apps/api/test/mc8b-log-proof.test.ts`.
 */
// 84/39 ved levering; 85/40 etter flettingen av main: WP-H3 la til ETT rått kall (`apps/api/src/worker-registry-wiring.ts`, kun en kontrollert konfigurasjonsfeil-tekst eller en konstant) som er ført ærlig inn i baselinen (ikke unntatt).
// 84/40 etter WP-SECFIX23: ett av de rå kallene i `modules/memory/src/memory-writer.ts` (embedding-feil for episoder) falt bort; taket strammet tilsvarende.
// 81/40 etter WP-WIRE1a: de tre rå kallene for enhetsregisterets fjernede oppfriskning (to i `apps/api/src/main.ts`, ett i `worker-main.ts`) finnes ikke lenger.
const RAW_CEILING = 81;
const FILE_CEILING = 40;

interface Baseline {
  schema: string;
  status: string;
  followup: string;
  raw_console_sites: Record<string, number>;
}
const baseline = JSON.parse(readFileSync(join(ROOT, "config/security/log-sink-baseline.json"), "utf8")) as Baseline;
const sites = scanConsoleSites();
const actual = rawCountsByFile(sites);

describe("loggsinkene er fryst som DEFERRED med en baseline som bare kan gå ned", () => {
  it("hver fil har nøyaktig så mange rå console-kall som baselinen sier (ingen nye, ingen uregistrerte forbedringer)", () => {
    const problems: string[] = [];
    for (const [file, count] of actual) {
      const allowed = baseline.raw_console_sites[file];
      if (allowed === undefined) problems.push(`NY fil med ${count} rå console-kall: ${file} (pakk feiltekst i redactLogText eller logg kun err.name/kode)`);
      else if (count > allowed) problems.push(`${file}: ${count} rå console-kall, baselinen tillater ${allowed}`);
      else if (count < allowed) problems.push(`${file}: ${count} rå console-kall, baselinen sier ${allowed}: STRAM INN baselinen (taket skal være lik det faktiske antallet)`);
    }
    for (const file of Object.keys(baseline.raw_console_sites)) if (!actual.has(file)) problems.push(`${file} står i baselinen men har ingen rå console-kall lenger: fjern raden`);
    expect(problems).toEqual([]);
  });

  it("ratchet: totalt antall rå kall og filer kan bare gå ned (pinnet i testkoden)", () => {
    const total = [...actual.values()].reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(RAW_CEILING);
    expect(actual.size).toBeLessThanOrEqual(FILE_CEILING);
    expect(Object.values(baseline.raw_console_sites).reduce((a, b) => a + b, 0)).toBe(total);
  });

  it("skanneren er ikke blind: den ser hundrevis av kall og alle tre klassene finnes", () => {
    expect(sites.length).toBeGreaterThan(300);
    for (const risk of ["SAFE", "REDACTED", "RAW"] as const) expect(sites.filter((s) => s.risk === risk).length, risk).toBeGreaterThan(5);
  });

  it("baselinen er merket DEFERRED og har oppfølging; filen bærer ingen personnavn, e-postadresser eller hemmelighetsformer", () => {
    expect(baseline.schema).toBe("jarvis.log-sink-baseline/1");
    expect(baseline.status).toBe("DEFERRED");
    expect(baseline.followup.length).toBeGreaterThan(30);
    const raw = readFileSync(join(ROOT, "config/security/log-sink-baseline.json"), "utf8");
    expect(raw).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(raw).not.toMatch(/(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{12,}|-----BEGIN|ghp_[A-Za-z0-9]{20,})/);
  });
});

describe("SELVTEST: klassifiseringen feller på rå feiltekst og slipper trygge former", () => {
  const classify = (body: string): string[] => scanConsoleInSource("synthetic/example.ts", `function f(err: unknown, error: Error, result: { error: Error }, listenerError: unknown): void {\n${body}\n}`).map((s) => s.risk);

  it("RAW: .message, .stack, bart feilobjekt, mal-interpolasjon, String(err), JSON.stringify(err), spredning og stenografi", () => {
    expect(classify(`console.error(JSON.stringify({ msg: "x", error: (err as Error).message.slice(0, 80) }));`)).toEqual(["RAW"]);
    expect(classify(`console.error("x", err);`)).toEqual(["RAW"]);
    expect(classify("console.warn(`feil: ${err}`);")).toEqual(["RAW"]);
    expect(classify(`console.warn("feil " + String(err));`)).toEqual(["RAW"]);
    expect(classify(`console.error(JSON.stringify({ msg: "x", cause: JSON.stringify(err) }));`)).toEqual(["RAW"]);
    expect(classify(`console.error(JSON.stringify({ msg: "x", err }));`)).toEqual(["RAW"]);
    expect(classify(`console.error(JSON.stringify({ msg: "x", ...err }));`)).toEqual(["RAW"]);
    expect(classify(`console.error(error.stack);`)).toEqual(["RAW"]);
    expect(classify(`console.error(result.error.message);`)).toEqual(["RAW"]);
    expect(classify(`console.error(JSON.stringify({ msg: "x", error: err instanceof Error ? err.message : String(err) }));`)).toEqual(["RAW"]);
  });

  it("RAW: feilen slått sammen med tekst (`+`), og HVER egenskap som bærer feiltekst eller leverandørdata (en fjernet egenskap i listen er en synlig endring)", () => {
    expect(classify(`console.warn("feil: " + err);`)).toEqual(["RAW"]);
    expect(classify(`console.warn(err + " feilet");`)).toEqual(["RAW"]);
    for (const prop of ["message", "stack", "cause", "response", "body", "data", "detail", "details", "text", "original", "errors", "where", "hint", "cmd"]) {
      expect(classify(`console.error(JSON.stringify({ msg: "x", v: error.${prop} }));`), prop).toEqual(["RAW"]);
    }
  });

  it("SAFE: klasse/kode/status og sammenligninger skriver ikke feilteksten (name, code, status, err === undefined)", () => {
    for (const prop of ["name", "code", "status"]) expect(classify(`console.error(JSON.stringify({ msg: "x", v: error.${prop} }));`), prop).toEqual(["SAFE"]);
    expect(classify(`console.log(err === undefined);`)).toEqual(["SAFE"]);
    expect(classify(`console.log(err !== null && "ok");`)).toEqual(["SAFE"]);
  });

  it("SAFE: kun klasse/kode, instanceof, kontrollflyt, hjelpere som gir etikett, og felt uten feilobjekt", () => {
    expect(classify(`console.error(JSON.stringify({ msg: "x", error: err instanceof Error ? err.name : "unknown" }));`)).toEqual(["SAFE"]);
    expect(classify(`console.error(JSON.stringify({ msg: "x", code: (err as { code?: string }).code }));`)).toEqual(["SAFE"]);
    expect(classify(`console.error(JSON.stringify({ msg: "x", code: codeOf(err), label: safeLabel(error) }));`)).toEqual(["SAFE"]);
    expect(classify(`console.log("klar", 3, { count: 2 });`)).toEqual(["SAFE"]);
    expect(classify(`if (err) console.warn(JSON.stringify({ msg: "x" }));`)).toEqual(["SAFE"]);
    expect(classify(`console.error(JSON.stringify({ error: error.name, error_code: error.code }));`)).toEqual(["SAFE"]);
  });

  it("REDACTED: feiltekst gjennom en kjent redigerer; en rå verdi ved siden av redigereren vinner (RAW)", () => {
    expect(classify(`console.error(JSON.stringify({ msg: "x", error: redactLogText((err as Error).message) }));`)).toEqual(["REDACTED"]);
    expect(classify(`console.error(redactForLog(err));`)).toEqual(["REDACTED"]);
    expect(classify(`console.error(JSON.stringify({ a: redactLogText("x"), b: (err as Error).message }));`)).toEqual(["RAW"]);
  });

  it("en ny RAW-fil blir sett av filskanneren (så testen over feller den)", () => {
    const found = scanConsoleInSource("synthetic/new-file.ts", `export function g(err: Error): void { console.error(err.message); }`);
    expect(found).toHaveLength(1);
    expect(found[0]?.risk).toBe("RAW");
    expect(rawCountsByFile(found).get("synthetic/new-file.ts")).toBe(1);
  });
});
