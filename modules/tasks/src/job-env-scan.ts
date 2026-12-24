import { GIT_LOCAL_HARDENING_ARGS } from "./git-policy.ts";
import { GIT_GRAPH_ENV } from "./job-container-spec.mjs";
import { COMMIT_TEXT_FORMAT, OBJECT_ID_PATTERN, PATCH_ARGS } from "./job-change-scan.ts";
import { MIN_JOB_ENV_SECRET_LENGTH, needleParts, type JobOutputLeak } from "./job-output-guard.ts";
import type { ExecResult } from "./sandbox.ts";

/**
 * WP-SECFIX3: den eksakte jobb-env-verdien testes DER VERDIEN LIGGER, inne i sandboxen.
 *
 * Hvorfor: i host-modus (`JARVIS_JOB_RUNNER=host`, den anbefalte produksjonsmodusen) redigerer runneren hver env-verdi ut av ALL stdout/stderr før workeren ser den (`registerSecrets` + `redact` i `ops/job-runner/lib/jobs.mjs`). Vakten
 * (`job-output-guard.ts`) leser nettopp slik utdata fra `git log -p`/`git diff`, så en nøkkel som agenten skrev inn i en fil kom som `[REDACTED]` og den eksakte sammenligningen kunne aldri treffe. Mønsterskanneren kjenner heller ikke et vilkårlig nøkkelformat.
 *
 * Løsningen: et lite node-skript kjøres i sandboxen med jobbens env (prosess-, container- og host-modus: jobb-env er allerede miljøet til hver `exec`; ingenting sendes per kall). Skriptet leser git selv (samme herdede argumenter, samme formater og samme lesing
 * som `scanJobChanges`), sammenligner verdiene i `process.env` med det som er i ferd med å bli publisert, og skriver KUN indekser og en fast ordliste tilbake (`HIT:<indeks>:<message|patch>`, `ABSENT:<indeks>`, `INCOMPLETE:<kode>`, `DONE`) - aldri en verdi,
 * aldri tekst fra git. Verdien står aldri i argv (argv har kun navnene), aldri i utdata og aldri i runnerens logg. Navn velges av workeren, og indeksen kartlegges tilbake til navnet der, så skriptet kan ikke påvirke hva som meldes utover treff/ikke-treff.
 *
 * Lukket protokoll, fail closed: alt annet enn exit 0 + en siste linje `DONE` + kun `HIT`-linjer er `secret_scan_incomplete` (exec feilet eller ble avkortet, et navn finnes ikke i sandboxen, git feilet, ukjent tegnkoding, ukjent utskrift).
 * Et treff vinner over alt annet (`secret_in_job_output file=<commit-message|changes> rule=jobenv:<NAVN>`).
 *
 * Regelen for verdiene er NØYAKTIG den i `needleParts` (job-output-guard.ts): hele verdien, verdien uten blanke i endene, og for en flerlinjet verdi hver trimmede linje; hver del må være minst 9 tegn, så korte felles linjer aldri gir treff alene.
 * Skopet er det samme som vaktens diff-tolker: kun TILLAGTE linjer (en per fil, sammenføyd med linjeskift), filnavn og commit-melding/identitet per commit; fjernede linjer, kontekst og det som allerede lå i basen teller ikke.
 * Skriptet har sin EGEN kopi av tolkeren og delene (det kjører i sandboxen og kan ikke importere noe); `wpsecfix3-job-guard-exact-value.test.ts` kjører det mot ekte git og krever samme svar som vakten for hver tilstand.
 *
 * Grense (uendret): mønsterskanneren og diff-tolkeren hos workeren BEHOLDES og dekker nøkler som IKKE er jobb-env-verdier (så godt den kan i host-modus); en nøkkel utenfor jobb-env som runneren redigerer er kun dekket av mønsterskannen.
 * Vert og container (de to godkjente runner-modusene) setter jobb-env i sandboxen. Finnes et navn likevel ikke der (en runner som ikke gir jobb-env videre), svarer skriptet `ABSENT` og jobben stopper lukket (`secret_scan_incomplete`), aldri «ren».
 */

/** Tak for ett kall (git leser hele diffen). Kjøres kun når minst én env-verdi er lang nok til å sammenlignes. */
export const JOB_ENV_SCAN_TIMEOUT_MS = 120_000;

/**
 * Selve skriptet (kjøres som `node -e <skript> <json>`; `process.argv[1]` er JSON-konfigen `{ min, git, env, fmt, patch, base, names }`, og `tip` (en objekt-id) når den endelige commiten skannes: da leses `base..tip` og verken HEAD eller indeksen; et tomt område er der `INCOMPLETE:empty`, aldri «ren»).
 * `env` (`GIT_GRAPH_ENV`, eller miljøet til det rene repoet) legges over `process.env` for hvert git-kall i skriptet, så foreldrene leses fra commit-objektene også her.
 * Kun ASCII, under 8192 tegn (grensen for ett argv-element hos runneren), uten mal-strenger.
 * `\x00`/`\x01` skrives som escape-sekvenser i selve skriptet (String.raw bevarer skråstrekene).
 */
export const JOB_ENV_SCAN_SCRIPT: string = String.raw`"use strict";
const cp = require("node:child_process");
const cfg = JSON.parse(process.argv[1]);
const out = [];
const needles = [];
cfg.names.forEach((name, i) => {
  const value = process.env[name];
  const parts = new Set();
  if (typeof value === "string") {
    const add = (part) => { if (part.length >= cfg.min) parts.add(part); };
    add(value);
    add(value.trim());
    if (value.includes("\n")) for (const line of value.split(/\r?\n/)) add(line.trim());
  }
  if (parts.size === 0) out.push("ABSENT:" + i);
  else needles.push({ i, parts: Array.from(parts) });
});
const seen = new Set();
const scan = (text, scope) => {
  for (const n of needles) {
    const key = n.i + ":" + scope;
    if (!seen.has(key) && n.parts.some((part) => text.includes(part))) { seen.add(key); out.push("HIT:" + key); }
  }
};
const run = (args) => cp.spawnSync("git", cfg.git.concat(args), { encoding: "utf8", maxBuffer: 268435456, env: Object.assign({}, process.env, cfg.env) });
const read = (args) => {
  const r = run(args);
  if (r.error || r.status !== 0) throw new Error("git");
  return r.stdout;
};
const HEADER = /^(index |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |--- |\+\+\+ |Binary files |GIT binary patch)/;
const unquote = (name) => (name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name);
const diffFile = (line) => { const rest = line.slice(11); const at = rest.indexOf(" b/"); return unquote(at >= 0 ? rest.slice(at + 3) : rest); };
const headerFile = (value) => { const name = unquote(value.split("\t")[0]); if (name === "/dev/null") return null; return name.startsWith("b/") ? name.slice(2) : name; };
const scanPatch = (patch) => {
  const sections = [];
  let cur = null;
  let mode = "meta";
  const meta = () => { if (cur === null || !cur.raw) { cur = { file: "commit-message", lines: [], raw: true }; sections.push(cur); } return cur; };
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) { cur = { file: diffFile(line), lines: [], raw: false }; sections.push(cur); mode = "header"; continue; }
    if (mode === "header" && cur !== null) {
      if (line.startsWith("@@")) { mode = "hunk"; continue; }
      if (HEADER.test(line)) {
        if (line.startsWith("+++ ")) { const name = headerFile(line.slice(4)); if (name !== null) cur.file = name; }
        continue;
      }
      mode = "meta";
    } else if (mode === "hunk" && cur !== null) {
      if (line.startsWith("@@")) continue;
      if (line.startsWith("+")) { cur.lines.push(line.slice(1)); continue; }
      if (line.startsWith("-") || line.startsWith("\\")) continue;
      mode = "meta";
    }
    meta().lines.push(line);
  }
  for (const s of sections) { scan(s.file, "patch"); scan(s.lines.join("\n"), "patch"); }
};
try {
  const head = cfg.tip ? { status: 0 } : run(["rev-parse", "-q", "--verify", "HEAD"]);
  if (head.error || (head.status !== 0 && head.status !== 1)) throw new Error("git");
  if (head.status === 0) {
    const range = cfg.base + ".." + (cfg.tip || "HEAD");
    const messages = read(["log", cfg.fmt, range]);
    if (cfg.tip && messages === "") throw new Error("empty");
    for (const record of messages.split("\x00")) {
      const text = record.startsWith("\n") ? record.slice(1) : record;
      if (text === "") continue;
      const sep = text.indexOf("\x01");
      if (sep < 0 || !/^(utf-?8)?$/i.test(text.slice(0, sep))) throw new Error("encoding");
      scan(text.slice(sep + 1), "message");
    }
    scanPatch(read(["log", "-p", "-m", "--format="].concat(cfg.patch, [range])));
  }
  if (!cfg.tip) scanPatch(read(["diff", "--cached"].concat(cfg.patch, [cfg.base])));
  out.push("DONE");
} catch (error) {
  out.push("INCOMPLETE:" + (error instanceof Error && /^(git|encoding|empty)$/.test(error.message) ? error.message : "internal"));
}
process.stdout.write(out.join("\n") + "\n");
`;

/** Navnene på jobb-env-verdiene som kan sammenlignes (minst én del på 9 tegn eller mer, samme regel som vakten). Rekkefølgen er indeksene skriptet svarer med. */
export function jobEnvScanNames(jobEnv: Readonly<Record<string, string>>): string[] {
  return Object.entries(jobEnv).filter(([, value]) => needleParts(value).length > 0).map(([name]) => name);
}

export interface JobEnvScanInput {
  /** `sandbox.exec` uten ekstra env: jobb-env er allerede sandboxens miljø. */
  exec: (command: string, args: string[], timeoutMs: number) => ExecResult | Promise<ExecResult>;
  jobEnv: Readonly<Record<string, string>>;
  /** Utgangspunktet fra `resolveBaseSha` (før agenten kjørte). */
  baseSha: string;
  /**
   * Satt = skanning av den ENDELIGE commiten (etter kodejobbens egen commit): skriptet leser `baseSha..<commitSha>` på SHA og hverken HEAD eller indeksen (config-feltet `tip`). Må være en objekt-id.
   * Utelatt = skanning før commit (`baseSha..HEAD` og indeksen).
   */
  commitSha?: string;
  /** git-argumentene skriptet bruker, når det skal lese et annet repo enn arbeidskopien (det rene repoet). Standard: `GIT_LOCAL_HARDENING_ARGS` i arbeidskopien. */
  git?: readonly string[];
  /** Miljøet som legges over `process.env` for skriptets git-kall. Standard: `GIT_GRAPH_ENV`. */
  env?: Readonly<Record<string, string>>;
}

const HIT_LINE = /^HIT:(\d+):(message|patch)$/;

/**
 * Kjører eksakt-testen i sandboxen. `null` = ingen jobb-env-verdi står i det som skal publiseres (eller ingen verdi er lang nok til å sammenlignes: da kjøres ingenting). Et treff gir `{ file, rule: "jobenv:<NAVN>" }`.
 * Kaster `secret_scan_incomplete` når svaret ikke kan stoles på (se filhodet): aldri stille godkjent.
 */
export async function scanJobEnvInSandbox(input: JobEnvScanInput): Promise<JobOutputLeak | null> {
  const names = jobEnvScanNames(input.jobEnv);
  if (names.length === 0) return null;
  if (!OBJECT_ID_PATTERN.test(input.baseSha) || (input.commitSha !== undefined && !OBJECT_ID_PATTERN.test(input.commitSha))) throw new Error("secret_scan_incomplete");
  const config = { min: MIN_JOB_ENV_SECRET_LENGTH, git: [...(input.git ?? GIT_LOCAL_HARDENING_ARGS)], env: { ...(input.env ?? GIT_GRAPH_ENV) }, fmt: COMMIT_TEXT_FORMAT, patch: [...PATCH_ARGS], base: input.baseSha, ...(input.commitSha !== undefined ? { tip: input.commitSha } : {}), names };
  let result: ExecResult;
  try {
    result = await input.exec("node", ["-e", JOB_ENV_SCAN_SCRIPT, JSON.stringify(config)], JOB_ENV_SCAN_TIMEOUT_MS);
  } catch {
    throw new Error("secret_scan_incomplete"); // runneren er borte, tidsavbrudd, avvist kall: ikke bevist ren
  }
  const lines = String(result.stdout ?? "").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  let wellFormed = result.code === 0 && !String(result.stderr ?? "").includes("[output_truncated]");
  let done = false;
  let hitName: string | undefined;
  let hitScope: "message" | "patch" = "patch";
  for (const [position, line] of lines.entries()) {
    const hit = HIT_LINE.exec(line);
    if (hit !== null) {
      const name = names[Number(hit[1])];
      if (name === undefined) wellFormed = false;
      else if (hitName === undefined) { hitName = name; hitScope = hit[2] === "message" ? "message" : "patch"; }
      continue;
    }
    if (line === "DONE" && position === lines.length - 1) { done = true; continue; }
    wellFormed = false; // ABSENT, INCOMPLETE og alt som ikke er protokollen
  }
  if (hitName !== undefined) return { file: hitScope === "message" ? "commit-message" : "changes", rule: `jobenv:${hitName}` };
  if (!wellFormed || !done) throw new Error("secret_scan_incomplete");
  return null;
}
