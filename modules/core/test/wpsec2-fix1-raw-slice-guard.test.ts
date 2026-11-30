import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/sink-guard.ts";

/**
 * WP-SEC2 fiks-runde 1 (review B, M3): STATISK VAKT mot «kutt FØR skann» i `modules/{tool-gateway,finance}/src`. En feiltekst fra en leverandør/transport/DB som kuttes med `.slice(0, n)` før den skannes kan la et halvt token stå igjen
 * (under skannerens minstelengde), så alle slike steder skal bruke `clipRedacted(tekst, n)` (skann først, kutt etterpå) eller `redactForLog`. Reviewerens mutanter (`clipRedacted(x, 80)` -> `x.slice(0, 80)`) overlevde fordi bare vaktens
 * tekst-regex så dem; nå felles vakten dem OG atferdstestene (`wpsec2-fix1-*-sinks.test.ts`) dem. Mønstrene: `.message.slice(`, `.message?.slice(`, `raw.slice(`, `rawBody.slice(` (reviewerens) og `reason.slice(`, `String(err)).slice(` (GW8/GW9/F1-mutantene).
 * Unntak står i `ALLOWED` med begrunnelse; en ny forekomst feller testen. Kjent, DEFERRED utenfor denne vakten (kutt på transportnivå før gatewayens skann): `stderr.slice(0, 160)` i docker-transport og `(x.message ?? "").slice(` i gce/live-transports.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PATTERN = /\.message\.slice\(|\.message\?\.slice\(|\braw\.slice\(|\brawBody\.slice\(|\breason\.slice\(|String\(err\)\)\.slice\(/g;

/** (fil, utdrag som må inneholde forekomsten) -> begrunnelse. Kun forekomster som IKKE er tekst fra en leverandør/feil. */
const ALLOWED: ReadonlyArray<{ file: string; contains: string; why: string }> = [
  { file: "modules/tool-gateway/src/github-app-auth.ts", contains: "raw.slice(0, MAX_REPOSITORIES + 1)", why: "`raw` er en liste med repositorier (array-slice for å begrense antall), ikke tekst" },
  { file: "modules/tool-gateway/src/personal/apple-dav.ts", contains: "raw.slice(1)", why: "iCalendar-linjefolding: fjerner ett ledende blankt tegn fra en fortsettelseslinje, ikke en kutt av feiltekst" }
];

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith(".ts")) out.push(full);
  }
}

/** Alle forekomster (fil -> linjer) av mønstrene i produktkode (kommentarer fjernet). */
export function rawSliceHits(text: string): string[] {
  const hits: string[] = [];
  for (const line of stripComments(text).split("\n")) if (new RegExp(PATTERN.source).test(line)) hits.push(line.trim());
  return hits;
}

describe("K7f: ingen rå `.slice(` av feiltekst i tool-gateway og finance (skann først, kutt etterpå)", () => {
  it("hver forekomst er en eksplisitt, begrunnet unntaksrad - en ny `x.message.slice(0, n)` feller testen", () => {
    const files: string[] = [];
    for (const mod of ["tool-gateway", "finance"]) walk(join(ROOT, "modules", mod, "src"), files);
    const unexpected: string[] = [];
    const used = new Set<number>();
    for (const file of files) {
      const rel = relative(ROOT, file);
      for (const hit of rawSliceHits(readFileSync(file, "utf8"))) {
        const allowed = ALLOWED.findIndex((a) => a.file === rel && hit.includes(a.contains));
        if (allowed >= 0) used.add(allowed);
        else unexpected.push(`${rel}: ${hit.slice(0, 160)}`);
      }
    }
    expect(unexpected, "kutt-før-skann: bruk clipRedacted(tekst, n) (eller redactForLog) i stedet for tekst.slice(0, n):\n" + unexpected.join("\n")).toEqual([]);
    // et unntak som ikke lenger finnes skal fjernes (listen skal ikke råtne)
    expect([...used].length, "ubrukt unntaksrad i ALLOWED - fjern den").toBe(ALLOWED.length);
  });

  it("vakten selv fanger reviewerens mutanter (GW1-GW12/F1-F9-formene) og lar lovlige former stå", () => {
    for (const mutant of [
      "const m = (err as Error).message.slice(0, 80);", "const r = failure.message.slice(0, 120);", "reason.slice(0, 200)", "const t = raw.slice(0, 60);", "const t = rawBody.slice(0, 200).trim();",
      "(err instanceof Error ? err.message : String(err)).slice(0, 80)", "parsed.error.message.slice(0, 200)", "stripePaymentIntent.last_payment_error?.message?.slice(0, 500) ?? null", "const x = String(err)).slice(0, 5)"
    ]) expect(rawSliceHits(mutant), mutant).toHaveLength(1);
    for (const fine of ["const m = clipRedacted((err as Error).message, 80);", "// (err as Error).message.slice(0, 80) står i en kommentar", "const first = items.slice(0, 10);", "const id = token.slice(0, 8);"]) expect(rawSliceHits(fine), fine).toHaveLength(0);
  });
});

/** Linjer med `err instanceof Error ? err.message : String(err)` som IKKE selv skanner teksten: hver mater en sink som skanner (navngitt), eller er ren klassifisering som aldri lagres/logges. */
const PLAIN_MESSAGE = /instanceof Error \? [A-Za-z]+\.message : String\(/;
const REDACTOR = /redactForLog|clipRedacted|redactLogText|scanForSecrets|redactVendorText/;
const ALLOWED_PLAIN: ReadonlyArray<{ file: string; contains: string; why: string }> = [
  { file: "modules/finance/src/service.ts", contains: 'releaseChildReservation(client, "stripe_refunds"', why: "sinken `releaseChildReservation` skriver `clipRedacted(reason, 200)` (atferdstest F1)" },
  { file: "modules/finance/src/service.ts", contains: 'releaseChildReservation(client, "vipps_captures"', why: "samme sink" },
  { file: "modules/finance/src/service.ts", contains: 'releaseChildReservation(client, "vipps_refunds"', why: "samme sink" },
  { file: "modules/finance/src/submit-guard.ts", contains: "const message = err instanceof Error", why: "ren klassifisering (`PRE_SEND_ERROR.test`), teksten lagres/logges ikke" },
  { file: "modules/tool-gateway/src/scheduler.ts", contains: "this.markFailed(err instanceof Error", why: "sinken `markFailed` skriver `clipRedacted(error, 300)` (atferdstest SCH1)" }
];

describe("K7f (del 2): feiltekst fra `err.message` går via en skanner før den lagres eller logges", () => {
  it("hver linje med `err instanceof Error ? err.message : String(err)` i tool-gateway/finance skanner selv, eller står i en begrunnet unntaksliste (mater en skannende sink)", () => {
    const files: string[] = [];
    for (const mod of ["tool-gateway", "finance"]) walk(join(ROOT, "modules", mod, "src"), files);
    const unexpected: string[] = [];
    const used = new Set<number>();
    for (const file of files) {
      const rel = relative(ROOT, file);
      for (const line of stripComments(readFileSync(file, "utf8")).split("\n")) {
        if (!PLAIN_MESSAGE.test(line) || REDACTOR.test(line)) continue;
        const allowed = ALLOWED_PLAIN.findIndex((a) => a.file === rel && line.includes(a.contains));
        if (allowed >= 0) used.add(allowed);
        else unexpected.push(`${rel}: ${line.trim().slice(0, 150)}`);
      }
    }
    expect(unexpected, "rå feiltekst: bruk redactForLog/clipRedacted:\n" + unexpected.join("\n")).toEqual([]);
    expect(used.size, "ubrukt unntaksrad i ALLOWED_PLAIN - fjern den").toBe(ALLOWED_PLAIN.length);
  });
});
