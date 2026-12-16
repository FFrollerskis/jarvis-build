import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanForSecrets } from "@jarvis/core";

/**
 * WP-H3 fiksrunde 1 (review B-I-9, PERSONVERN): repoet er OFFENTLIG. Alle `wph3-*`-filer (tester, støttefiler) og H3-kildene/-dokumentene under må være fri for personnavn, e-postadresser, vertsnavn, IP-adresser (utenom loopback),
 * telefonnumre, legitimasjons-URL-er og hemmelighetsformede verdier. Fiksturer er SYNTETISKE («Testperson A»), og verdier som ligner hemmeligheter bygges under kjøring av deler (aldri som bokstavelig i kilden).
 * Selve vakten bygger navnelistene av deler, så den ikke feller seg selv, og viser med positive kontroller at hvert mønster faktisk feller.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const join2 = (...p: string[]): string => p.join("");

/** Vanlige fornavn og etternavn en fikstur lett ender med (bygget av deler). Hele ord, uavhengig av store/små bokstaver. */
const NAMES = [["Ka", "ri"], ["O", "la"], ["Nord", "mann"], ["Han", "sen"], ["Ol", "sen"], ["Johan", "sen"], ["Lar", "sen"], ["Ander", "sen"], ["Peder", "sen"], ["Nil", "sen"], ["Kristian", "sen"], ["Jen", "sen"], ["Karl", "sen"], ["John", "sen"], ["Petters", "en"], ["Erik", "sen"], ["Hau", "gen"], ["Ing", "rid"], ["Sil", "je"], ["Esp", "en"], ["Sof", "ie"]].map((p) => join2(...p));
/** Eierens egne navn og kontoer (bygget av deler, som i runbook-vakten). */
const OWNER = [["Tob", "ias"], ["tswork", "flow"], ["FFroller", "skis"]].map((p) => join2(...p));

const NAME_RE = new RegExp(`\\b(?:${NAMES.join("|")})\\b`, "i");
const OWNER_RE = new RegExp(OWNER.join("|"));
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const CREDENTIAL_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s/@'"`]*:[^\s/@'"`]*@/i;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const URL_RE = /\bhttps?:\/\/([^\s/'"`)>:]+)/gi;
const PHONE_RE = /(?:\+|\b00)\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}\b/;
/** Verter en fikstur får bruke: loopback og reserverte testdomener (RFC 2606). */
const SAFE_HOST_RE = /^(?:localhost|127\.0\.0\.1|(?:[a-z0-9-]+\.)*(?:test|example|invalid|localhost))$/i;

/** Alt i teksten som ikke skal stå i et offentlig repo (tom liste = rent). */
function privacyProblems(text: string): string[] {
  const out: string[] = [];
  const name = NAME_RE.exec(text);
  if (name !== null) out.push(`personnavn: ${name[0]}`);
  if (OWNER_RE.test(text)) out.push("eierens navn eller konto");
  const email = EMAIL_RE.exec(text);
  if (email !== null) out.push(`e-postadresse: ${email[0]}`);
  const cred = CREDENTIAL_URL_RE.exec(text);
  if (cred !== null) out.push(`URL med legitimasjon: ${cred[0].replace(/:[^:@]*@/, ":***@")}`);
  for (const m of text.matchAll(IPV4_RE)) if (m[0] !== "127.0.0.1") out.push(`IP-adresse: ${m[0]}`);
  for (const m of text.matchAll(URL_RE)) if (!SAFE_HOST_RE.test(m[1] as string)) out.push(`vert: ${m[1]}`);
  if (PHONE_RE.test(text)) out.push("telefonnummer");
  // `named_secret` (en variabel med et hemmelig-lignende NAVN, f.eks. `password: "pw"` i en testpool) er en heuristikk for innhold, ikke for kildekode, og feller nesten hver DB-test; alle andre former (URL-legitimasjon, nøkkelformer) er med.
  for (const f of scanForSecrets(text).findings) if (f.kind !== "named_secret") out.push(`hemmelighetsformet verdi: ${f.kind}`);
  return out;
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "dist" || entry === "coverage") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
}

/** Alle `wph3-*`-filer i repoet (testene og støttefilene). */
function wph3Files(): string[] {
  const all: string[] = [];
  for (const top of ["apps", "modules", "packages"]) walk(join(ROOT, top), all);
  return all.filter((f) => basename(f).startsWith("wph3-")).map((f) => relative(ROOT, f)).sort();
}

/** H3-kildene og -dokumentene (filer som kun H3 eier; delte filer som `main.ts` er utenfor, de har mye eldre innhold). */
const H3_FILES = [
  "apps/api/src/worker-registry-wiring.ts", "apps/api/src/memory-data.ts", "apps/api/src/memory-data-routes.ts", "apps/api/src/control-center/workers.ts",
  "modules/core/src/services/worker-registry.ts", "modules/core/src/services/signal-drain.ts", "modules/erasure/src/memory-data-plan.ts", "modules/memory/src/export-json.ts",
  "modules/core/src/db/migrations/300_worker_registry.sql", "modules/core/src/db/migrations/301_governance_provenance_immutable.sql", "docs/runbooks/WPH3_MEMORY_CENTER.md"
];

describe("personvern: syntetiske fiksturer i et offentlig repo (fiksrunde 1, B-I-9)", () => {
  it("positive kontroller: hvert mønster feller (vakten er ikke vakuøs)", () => {
    const first = NAMES[0] as string;
    const samples: Array<[string, string]> = [
      ["personnavn", `navn: '${first}'`],
      ["eierens navn", `${OWNER[0]} eier dette`],
      ["e-post", `${join2("a", "@", "b", ".no")}`],
      ["legitimasjons-URL", `${join2("postgres", "://", "u", ":", "p", "@", "h", "/d")}`],
      ["IP-adresse", `vert ${["10", "0", "0", "7"].join(".")}`],
      ["vert", `${join2("https", "://")}${["tjeneste", "no"].join(".")}/sti`],
      ["telefonnummer", `ring ${join2("+", "47")} 12 34 56 78`],
      ["hemmelighet", `nøkkel ${[join2("g", "hp"), "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("")}`]
    ];
    for (const [what, text] of samples) expect(privacyProblems(text), what).not.toEqual([]);
    // og rene eksempler feller ikke: loopback, reserverte testdomener, «Testperson A»
    expect(privacyProblems("Testperson A, http://127.0.0.1:3000/x, https://svar.example.test/y, a@b")).toEqual([]);
  });

  it("alle wph3-filer (tester og støttefiler) er fri for personnavn, e-poster, verter, IP-er, telefonnumre, legitimasjons-URL-er og hemmelighetsformede verdier", () => {
    const files = wph3Files();
    expect(files.length).toBeGreaterThanOrEqual(20); // sanity: skanneren finner filene
    const bad: Record<string, string[]> = {};
    for (const f of files) {
      const problems = privacyProblems(readFileSync(join(ROOT, f), "utf8"));
      if (problems.length > 0) bad[f] = [...new Set(problems)];
    }
    expect(bad).toEqual({});
  });

  it("H3-kildene, migrasjonene og runbooken er rene", () => {
    const bad: Record<string, string[]> = {};
    for (const f of H3_FILES) {
      const problems = privacyProblems(readFileSync(join(ROOT, f), "utf8"));
      if (problems.length > 0) bad[f] = [...new Set(problems)];
    }
    expect(bad).toEqual({});
  });
});
