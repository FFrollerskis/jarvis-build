import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PII_TOKENS, scanFingerprints, scanUnsaltedHashNames } from "./support/fingerprint-guard-ast.ts";

/**
 * WP-AUTH2b fiksrunde 1 (B-F2 = A-M2): vakt som tvinger valget mellom det NØKLEDE avtrykket (personopplysninger med lav entropi) og det vanlige `textFingerprint` (høy-entropi fritekst) i ALLE klasse C-adapterfiler.
 * Ren test (kun kildetekst, ingen database). Vakten er en STRUKTURELL, navnebasert sjekk (heuristikk): et NYTT usaltet avtrykk må enten bruke det nøklede avtrykket eller stå i inventaret under med begrunnelse; en personopplysning
 * under et nøytralt navn kan den ikke se (derfor kreves også en eksplisitt inventarlinje for ALLE plain-kall, ikke bare de med personnavn).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const EXCLUDED = new Set([
  "modules/tool-gateway/src/class-c-pipeline.ts", // DEFINERER `textFingerprint` (og hasher med createHash)
  "modules/tool-gateway/src/class-c-fingerprint.ts" // DEFINERER det nøklede avtrykket (createHmac)
]);

function classCFiles(): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(`${ROOT}modules`, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    let names: string[] = [];
    try { names = readdirSync(`${ROOT}modules/${entry.name}/src`); } catch { continue; }
    for (const name of names) if (/^class-c-.*\.ts$/.test(name)) files.push(`modules/${entry.name}/src/${name}`);
  }
  return files.filter((f) => !EXCLUDED.has(f)).sort();
}
const SCANNED = classCFiles();
const read = (rel: string): string => readFileSync(`${ROOT}${rel}`, "utf8");

/**
 * INVENTAR over alle USALTEDE avtrykk i klasse C-adapterne (fil -> antall kall, begrunnelse). F-7: Drive-filnavn er FLYTTET til det nøklede avtrykket (de bærer ofte person-/firmanavn) og står ikke lenger her; det som er igjen er
 * UTSATT (DEFERRED) med begrunnelse: GitHub-tittelen/kommentarteksten og Vercel-sammendraget (se runbook §12.6). Restrisikoen er at en gjettet, eksakt tekst kan BEKREFTES mot raden (ingen utlevering). Personopplysninger (navn på personer,
 * e-post, telefon, organisasjon, filnavn) har aldri en linje her.
 */
const PLAIN_INVENTORY: Readonly<Record<string, { calls: number; why: string }>> = {
  "modules/tool-gateway/src/class-c-adapter-github.ts": { calls: 3, why: "pull request-tittel (to kall) og kommentartekst (ett kall, sammenlignes med transportens `body_fingerprint`, som lesehandlingen selv lager usaltet): utsatt (DEFERRED), ikke personopplysninger etter navnene" },
  "modules/tool-gateway/src/class-c-adapter-vercel.ts": { calls: 1, why: "sammendrag av ANDRE nøklers navn/type/mål (konfigurasjonsmetadata, ikke personopplysninger; aldri verdier)" }
};
/** Plain-kall som ER personopplysninger etter navnene: INGEN fil er lenger godkjent (F-7: Drive-filnavn bruker det nøklede avtrykket). */
const PII_NAMED_PLAIN_ALLOWED = new Set<string>();

describe("selvtest: vakten feller usaltet avtrykk av personopplysninger (og lar høy-entropi tekst og det nøklede avtrykket passere)", () => {
  const scan = (source: string) => scanFingerprints(source, "synthetic.ts");
  const piiCalls = (source: string) => scan(source).calls.filter((c) => c.pii);

  it("NEGATIV: direkte kall, lokal hjelper, hjelper-av-hjelper, alias-import, funksjonsdeklarasjon og personnavn kun i egenskaps-/variabelnavnet feller alle", () => {
    const sources: Record<string, string> = {
      direct: `import { classCTextFingerprint } from "@jarvis/tool-gateway"; export const s = (list: string[]) => ({ emails: classCTextFingerprint(list.join("\\n")) });`,
      wrapper: `import { classCTextFingerprint } from "@jarvis/tool-gateway"; const fp = (t: string) => classCTextFingerprint(t) as unknown as Record<string, unknown>; export const s = (c: any) => ({ phone: fp(c.phone) });`,
      wrapper_of_wrapper: `import { textFingerprint } from "./class-c-pipeline.ts"; const a = (t: string) => textFingerprint(t); const b = (t: string) => a(t); export const s = (f: any) => b(f.given_name);`,
      // hjelper-av-hjelper med den ytre hjelperen DEFINERT FØR den indre (krever flere runder, ikke ett gjennomløp)
      wrapper_of_wrapper_reversed: `import { textFingerprint } from "./class-c-pipeline.ts"; const b = (t: string) => { return a(t); }; const a = (t: string) => (textFingerprint(t)); export const s = (f: any) => b(f.given_name);`,
      alias_variable: `import { textFingerprint } from "./class-c-pipeline.ts"; const hash = textFingerprint; export const s = (c: any) => hash(c.phone);`,
      alias_import: `import { textFingerprint as hashIt } from "./class-c-pipeline.ts"; export const s = (p: any) => hashIt(p["organization"]);`,
      function_declaration: `import { classCTextFingerprint } from "@jarvis/tool-gateway"; function fingerprintOf(text: string) { return classCTextFingerprint(text); } export const s = (c: any) => fingerprintOf(c.display_name);`,
      property_name_only: `import { textFingerprint } from "./class-c-pipeline.ts"; export const s = (value: string) => ({ organization: textFingerprint(value) });`,
      variable_name_only: `import { textFingerprint } from "./class-c-pipeline.ts"; export const s = (v: string) => { const emailDigest = textFingerprint(v); return emailDigest; };`,
      address_and_norwegian: `import { textFingerprint } from "./class-c-pipeline.ts"; export const s = (k: any) => [textFingerprint(k.adresse), textFingerprint(k.telefon), textFingerprint(k.epost), textFingerprint(k.navn)];`
    };
    for (const [label, source] of Object.entries(sources)) expect(piiCalls(source).length, label).toBeGreaterThanOrEqual(1);
    expect(piiCalls(sources["address_and_norwegian"]!)).toHaveLength(4);
  });

  it("NEGATIV: direkte import av createHash/createHmac fra node:crypto i en adapter feller (adaptere hasher aldri selv)", () => {
    expect(scan(`import { createHash } from "node:crypto"; export const h = (s: string) => createHash("sha256").update(s).digest("hex");`).forbiddenImports).toHaveLength(1);
    expect(scan(`import { createHmac as mac } from "crypto"; export const h = (s: string) => mac("sha256", "k").update(s).digest("hex");`).forbiddenImports).toHaveLength(1);
    expect(scan(`import { randomUUID } from "node:crypto"; export const id = () => randomUUID();`).forbiddenImports).toEqual([]);
  });

  it("POSITIV: tittel/kommentartekst (ingen personnavn) er ikke et personkall (men telles likevel, så inventaret må godkjenne det); det nøklede avtrykket med literal etikett er ikke et plain-kall", () => {
    const title = scan(`import { textFingerprint } from "./class-c-pipeline.ts"; export const t = (pr: any) => ({ title: textFingerprint(pr.title) });`);
    expect(title.calls).toHaveLength(1);
    expect(title.calls[0]!.pii).toBe(false);
    const keyed = scan(`import { classCKeyedFingerprint } from "@jarvis/tool-gateway"; export const k = (c: any) => [classCKeyedFingerprint.value("contact_name", c.name), classCKeyedFingerprint.set("contact_emails", c.emails)];`);
    expect(keyed.calls).toEqual([]);
    expect(keyed.keyedCalls).toEqual([{ line: 1, method: "value", field: "contact_name" }, { line: 1, method: "set", field: "contact_emails" }]);
  });

  it("NEGATIV: det nøklede avtrykket med en BEREGNET etikett gir `field: null` (etiketten må være en streng-literal), og en egen avtrykker-instans i kildekoden registreres", () => {
    const dynamic = scan(`import { classCKeyedFingerprint } from "@jarvis/tool-gateway"; export const k = (field: string, v: string) => classCKeyedFingerprint.value(field, v);`);
    expect(dynamic.keyedCalls[0]!.field).toBeNull();
    const own = scan(`import { createClassCKeyedFingerprinter } from "@jarvis/tool-gateway"; const mine = createClassCKeyedFingerprinter(); export const f = (v: string) => mine.value("x", v);`);
    expect(own.constructedKeyedFingerprinter).toEqual([1]);
  });

  it("F-7 NEGATIV: navn på et usaltet tekstavtrykk i KODE feller (egenskap, elementtilgang, egenskapstilgang i mal, typefelt, hjelpernavn, mal uten innsetting); kommentarer og prosa som bare nevner SHA-256 slipper gjennom", () => {
    const names = (source: string) => scanUnsaltedHashNames(source, "synthetic.ts").map((h) => h.text);
    const flagged: Record<string, [string, string]> = {
      property_assignment: ["export const c = (lead: any) => ({ lead_id: lead.lead_id, title_sha256_12: lead.x });", "title_sha256_12"],
      element_access: ['export const c = (lead: Record<string, unknown>) => lead["title_sha256_12"];', "title_sha256_12"],
      property_access_in_template: ['export const n = (was: any) => `avtrykk: ${was?.sha256_12 ?? "ukjent"}`;', "sha256_12"],
      type_field: ["export type Fp = { sha256_12?: string; length?: number };", "sha256_12"],
      helper_name: ["export const sha256Of = (t: string) => t;", "sha256Of"],
      template_without_substitution: ["export const key = `body_sha256_12`;", "body_sha256_12"],
      content_hash_field: ["export const c = (m: any) => m.data.content_sha256;", "content_sha256"],
      upper_case: ["export const c = (m: any) => m.TITLE_SHA256_12;", "TITLE_SHA256_12"]
    };
    for (const [label, [source, expected]] of Object.entries(flagged)) expect(names(source), label).toContain(expected);
    expect(names("// title_sha256_12 er et usaltet avtrykk\nexport const a = 1; /* sha256_12 */")).toEqual([]);
    expect(names('export const note = "Navnet er ikke lagret; avtrykk SHA-256/12 finnes ikke her";')).toEqual([]);
    expect(names("export const t = `Slettingen er permanent (sha256 av teksten er ikke lagret)`;")).toEqual([]);
    expect(names("export const ok = (c: any) => ({ lead_id: c.lead_id, hmac_12: c.h });")).toEqual([]);
  });

  it("personnavn-mønsteret fanger de vanlige norske og engelske feltnavnene (og ikke nøytrale navn)", () => {
    for (const name of ["email", "emails", "e-mail", "epost", "phone", "phones", "telefon", "mobil", "name", "navn", "display_name", "given_name", "family_name", "organization", "organisation", "org", "company", "firma", "address", "adresse", "contact", "kontakt", "recipient", "mottaker", "sender", "person"]) expect(PII_TOKENS.test(name), name).toBe(true);
    for (const name of ["title", "body", "digest", "lines", "state", "value", "status", "stage", "closed_at", "etag", "comment", "key", "target"]) expect(PII_TOKENS.test(name), name).toBe(false);
  });
});

describe("ekte kilder: klasse C-adapterfilene", () => {
  it("vakten ser de kjente adapterfilene (glob-treff er ikke tomt), og de to definisjonsfilene er de eneste utelatte", () => {
    for (const expected of [
      "modules/comms/src/class-c-adapter.ts", "modules/business/src/class-c-adapter.ts", "modules/business/src/class-c-adapter-pipeline.ts", "modules/business/src/class-c-adapter-open-loops.ts",
      "modules/growth/src/class-c-adapter.ts", "modules/growth/src/class-c-adapter-experiment.ts", "modules/operations/src/class-c-adapter.ts", "modules/product/src/class-c-adapter.ts", "modules/agreements/src/class-c-adapter.ts",
      "modules/tool-gateway/src/class-c-adapter-drive.ts", "modules/tool-gateway/src/class-c-adapter-github.ts", "modules/tool-gateway/src/class-c-adapter-vercel.ts", "modules/tool-gateway/src/class-c-adapter-status-machine.ts"
    ]) expect(SCANNED, expected).toContain(expected);
    expect(SCANNED.length).toBeGreaterThanOrEqual(15);
    for (const excluded of EXCLUDED) expect(SCANNED).not.toContain(excluded);
  });

  it("ingen adapterfil importerer createHash/createHmac selv", () => {
    const offenders = SCANNED.flatMap((file) => scanFingerprints(read(file), file).forbiddenImports.map((i) => `${file}:${i}`));
    expect(offenders).toEqual([]);
  });

  it("ALLE usaltede avtrykk (plain) står i inventaret med riktig antall og begrunnelse; et nytt plain-kall, en fil uten inventarlinje eller et overskudd feller (velg det nøklede avtrykket for personopplysninger)", () => {
    const found: Record<string, number> = {};
    for (const file of SCANNED) {
      const { calls } = scanFingerprints(read(file), file);
      // kun KALL utenfor selve hjelperdefinisjonene (definisjonen `const fp = (t) => textFingerprint(t)` er ett kall som også telles: inventaret oppgir summen)
      if (calls.length > 0) found[file] = calls.length;
    }
    const expected: Record<string, number> = Object.fromEntries(Object.entries(PLAIN_INVENTORY).map(([file, entry]) => [file, entry.calls]));
    expect(found).toEqual(expected);
    for (const [file, entry] of Object.entries(PLAIN_INVENTORY)) expect(entry.why.length, file).toBeGreaterThan(30);
  });

  it("kall som ligner personopplysninger (navn, e-post, telefon, organisasjon, adresse, kontakt ...) er KUN tillatt i filer som er uttrykkelig godkjent (ingen etter F-7: filnavn er nøklet), og en godkjenning er i bruk", () => {
    const flagged: Record<string, number> = {};
    for (const file of SCANNED) {
      const pii = scanFingerprints(read(file), file).calls.filter((c) => c.pii);
      if (pii.length > 0) flagged[file] = pii.length;
    }
    expect(Object.keys(flagged).filter((file) => !PII_NAMED_PLAIN_ALLOWED.has(file)), "personopplysning med usaltet avtrykk").toEqual([]);
    for (const allowed of PII_NAMED_PLAIN_ALLOWED) expect(flagged[allowed] ?? 0, `${allowed}: stale godkjenning`).toBeGreaterThan(0);
  });

  it("F-7: Drive-adapteren har INGEN usaltede avtrykk og lager filnavn-avtrykket kun med det nøklede avtrykket under den ene faste etiketten `drive_file_name`", () => {
    const file = "modules/tool-gateway/src/class-c-adapter-drive.ts";
    const scan = scanFingerprints(read(file), file);
    expect(scan.calls).toEqual([]);
    expect(scan.keyedCalls.map((c) => `${c.method}:${c.field}`)).toEqual(["value:drive_file_name"]);
  });

  it("F-7: INGEN klasse C-adapterfil bruker navnet på et usaltet tekstavtrykk (`sha256_12`, `title_sha256_12`, ...) i kode; verken for å lese, kopiere eller lage det (kommentarer og prosa regnes ikke)", () => {
    const offenders = SCANNED.flatMap((file) => scanUnsaltedHashNames(read(file), file).map((h) => `${file}:${h.line}:${h.text}`));
    expect(offenders).toEqual([]);
  });

  it("kontaktadapteren (kommunikasjon) har INGEN usaltede avtrykk og bruker det nøklede avtrykket med nøyaktig de fire faste etikettene", () => {
    const file = "modules/comms/src/class-c-adapter.ts";
    const scan = scanFingerprints(read(file), file);
    expect(scan.calls).toEqual([]);
    expect(scan.keyedCalls.map((c) => `${c.method}:${c.field}`).sort()).toEqual(["set:contact_emails", "set:contact_phones", "value:contact_name", "value:contact_organization"]);
  });

  it("alle kall til det nøklede avtrykket har en streng-literal som etikett, og ingen kildefil lager sin egen avtrykker (kun den prosessvide `classCKeyedFingerprint`)", () => {
    for (const file of SCANNED) for (const call of scanFingerprints(read(file), file).keyedCalls) expect(call.field, `${file}:${call.line}`).not.toBeNull();
    const offenders: string[] = [];
    const visit = (dir: string): void => {
      for (const entry of readdirSync(`${ROOT}${dir}`, { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist") visit(rel); continue; }
        if (!entry.name.endsWith(".ts") || rel === "modules/tool-gateway/src/class-c-fingerprint.ts") continue;
        if (/\bcreateClassCKeyedFingerprinter\s*\(/.test(read(rel))) offenders.push(rel);
      }
    };
    for (const module of readdirSync(`${ROOT}modules`, { withFileTypes: true })) if (module.isDirectory()) { try { visit(`modules/${module.name}/src`); } catch { /* ingen src */ } }
    visit("apps/api/src");
    expect(offenders).toEqual([]);
  });
});
