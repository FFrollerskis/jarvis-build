// Kjøres direkte: `node --experimental-transform-types ops/supply/risk.ts [--cwd <mappe>] [--base <ref>] [--head <ref>] (--fetch | --snapshot <fil>) [--json]`
//
// WP-EV7: porten `supply-risk`. For hver pakke@versjon som er NY i lockfilene (pnpm og npm) mellom base og head kontrolleres registerdata: integritet, tarballens vert, alder, installasjonsskript,
// avvikling, ny utgiver, mistet proveniens-attestering og sårbarhetsråd. Registerdata er UBETRODD: kun typede felt leses, og tekst fra registeret skrives aldri ut. Uten data (ingen kilde, nettverksfeil,
// uventet form) er pakken UKJENT og krever eierens vurdering (fail closed). Uten nye pakker slås ingenting opp. Et råd er ubekreftet til primærkilden er kontrollert; porten godkjenner ingenting:
// enhver avhengighetsendring er fortsatt klasse E2. Exit: 0 = ingen funn, 1 = funn, 2 = kan ikke kjøre.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lookalikes } from "../../modules/self-modification/src/evolution/supply-chain.ts";
import { isDirectRun, listFiles, listPresentFiles, readAt } from "../evolution/dependency-check.ts";
import { isTestPath } from "../evolution/build-files.ts";
import { classifyLockEntry, parseLockfile } from "../evolution/lockfile.ts";
import { censorUrls } from "../evolution/redact.ts";
import { REGISTRY, httpRegistrySource, type Lookup, type RegistrySource } from "./registry-fetch.ts";
import { isCanonicalNpmSource, isNpmLockfile, npmPackages } from "./sbom.ts";

export const MIN_VERSION_AGE_DAYS = 7;
export const MIN_PACKAGE_AGE_DAYS = 30;
const DAY_MS = 86_400_000;
const SNAPSHOT_SCHEMA = "ci-registry-snapshot/v1";

export interface LockInputs { lockfile: string | null; npmLockfiles: Readonly<Record<string, string>> }
/** `integrity` er tom når pakken bare finnes som upinnet forekomst (se `npmPackages`: løftet avhengighet i en bundlet pakke). */
export interface NewPackage { name: string; version: string; integrity: string; registry: boolean; sources: string[]; unpinned?: boolean }
export interface RiskFinding { code: string; severity: "rejected" | "owner_review"; detail: string }
export interface RiskReport { findings: RiskFinding[]; checked: string[]; looked_up: string[] }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** `navn@versjon` til utskrift: en ikke-semver «versjon» kan være en URL med legitimasjon og gjentas aldri. */
const idOf = (name: string, version: string): string => `${NAME.test(name) && name.length <= 214 ? name : "<ugyldig navn>"}@${SEMVER.test(version) ? version : "<ikke-semver>"}`;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Hva er nytt?

/** `integrity: null` = upinnet forekomst: verken kilde eller hash, så den sammenlignes aldri. */
interface Locked { name: string; version: string; integrity: string | null; registry: boolean; source: string }

function locked(input: LockInputs): Locked[] {
  const out: Locked[] = [];
  if (input.lockfile !== null) {
    for (const entry of parseLockfile(input.lockfile).packages.values()) out.push({ name: entry.name, version: entry.version, integrity: entry.resolution?.["integrity"] ?? "", registry: classifyLockEntry(entry).registry, source: "pnpm-lock.yaml" });
  }
  for (const [file, raw] of Object.entries(input.npmLockfiles).sort(([a], [b]) => byString(a, b))) {
    for (const p of npmPackages(file, raw)) {
      // ekte innebygde pakker (se npmPackages) er en del av foreldrepakkens tarball og slås ikke opp for seg; en løftet en kan npm likevel hente fra registeret
      if (p.checkRegistry) out.push({ name: p.name, version: p.version, integrity: p.integrity, registry: isCanonicalNpmSource(p) && p.integrity.startsWith("sha512-"), source: file });
      else if (p.unpinnedHoisted) out.push({ name: p.name, version: p.version, integrity: null, registry: true, source: file });
    }
  }
  return out;
}

export function newPackages(before: LockInputs, after: LockInputs): { added: NewPackage[]; integrityChanged: string[]; knownNames: Set<string> } {
  const base = new Set<string>();
  const pinned = new Map<string, Set<string>>();
  const knownNames = new Set<string>();
  for (const p of locked(before)) {
    knownNames.add(p.name);
    const key = `${p.name}@${p.version}`;
    base.add(key);
    if (p.integrity !== null) pinned.set(key, (pinned.get(key) ?? new Set()).add(p.integrity));
  }
  const added = new Map<string, NewPackage>();
  const changed = new Set<string>();
  for (const p of locked(after)) {
    const key = `${p.name}@${p.version}`;
    // en upinnet forekomst av en kjent versjon er ikke ny; en pinnet forekomst av en versjon basen bare hadde upinnet, er ny (hashen er aldri kontrollert)
    if (p.integrity === null ? base.has(key) : pinned.has(key)) {
      if (p.integrity !== null && !pinned.get(key)?.has(p.integrity)) changed.add(key);
      continue;
    }
    const existing = added.get(key);
    if (existing === undefined) added.set(key, { name: p.name, version: p.version, integrity: p.integrity ?? "", registry: p.registry, sources: [p.source], unpinned: p.integrity === null });
    else {
      existing.sources.push(p.source);
      existing.registry &&= p.registry;
      existing.unpinned ||= p.integrity === null;
      if (existing.integrity === "" && p.integrity !== null) existing.integrity = p.integrity;
    }
  }
  return { added: [...added.keys()].sort(byString).map((k) => added.get(k) as NewPackage), integrityChanged: [...changed].sort(byString), knownNames };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Risikoregler

/** Hver del av `integrity` som [algoritme, verdi]; en del i ukjent form får tom algoritme (den kan ikke kontrolleres). */
const integrityParts = (value: string): [string, string][] => value.split(/\s+/).filter((part) => part !== "").map((part) => {
  const m = /^(sha(?:1|256|384|512))-(.+)$/.exec(part);
  return m === null ? ["", part] : [m[1] as string, m[2] as string];
});
const timeOf = (value: unknown): number | null => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : null;
};
const publisherOf = (manifest: Record<string, unknown>): string | null => (isRecord(manifest["_npmUser"]) && typeof manifest["_npmUser"]["name"] === "string" ? manifest["_npmUser"]["name"] : null);
const hasProvenance = (manifest: Record<string, unknown>): boolean => isRecord(manifest["dist"]) && isRecord(manifest["dist"]["attestations"]) && isRecord(manifest["dist"]["attestations"]["provenance"]);
const hasInstallScript = (manifest: Record<string, unknown>): boolean => {
  const scripts = isRecord(manifest["scripts"]) ? manifest["scripts"] : {};
  return ["preinstall", "install", "postinstall"].some((k) => Boolean(scripts[k])) || manifest["gypfile"] === true || manifest["hasInstallScript"] === true;
};

/** Forrige versjon: den sist publiserte før denne (forhåndsversjoner teller bare når denne er en). */
function previousManifest(versions: Record<string, unknown>, time: Record<string, unknown>, version: string, published: number): Record<string, unknown> | null {
  const prerelease = version.includes("-");
  let best: { at: number; manifest: Record<string, unknown> } | null = null;
  for (const [other, manifest] of Object.entries(versions)) {
    const at = timeOf(time[other]);
    if (other === version || at === null || at >= published || !isRecord(manifest) || (!prerelease && other.includes("-"))) continue;
    if (best === null || at > best.at) best = { at, manifest };
  }
  return best?.manifest ?? null;
}

function packageFindings(p: NewPackage, lookup: Lookup, now: number, report: (rule: string, severity: RiskFinding["severity"], detail: string) => void): void {
  if (lookup.status === "unavailable") return report("registry_data_unavailable", "owner_review", `ingen registerdata (${lookup.reason}): ukjent krever eierens vurdering`);
  if (lookup.status === "not_found") return report("registry_not_found", "rejected", "pakken finnes ikke i det offentlige registeret (fjernet, omdøpt eller forveksling med et privat navn)");
  const doc = lookup.doc;
  if (!isRecord(doc) || !isRecord(doc["versions"])) return report("registry_data_unavailable", "owner_review", "registeret svarte med en uventet form");
  const manifest = Object.hasOwn(doc["versions"], p.version) ? doc["versions"][p.version] : undefined;
  if (manifest === undefined) return report("registry_not_found", "rejected", "versjonen finnes ikke i registeret (avpublisert eller aldri publisert)");
  if (!isRecord(manifest) || !isRecord(manifest["dist"])) return report("registry_data_unavailable", "owner_review", "registeret svarte med en uventet form for versjonen");
  const dist = manifest["dist"];

  if (typeof dist["integrity"] !== "string") report("registry_integrity_missing", "owner_review", "registeret oppgir ingen integritet for versjonen");
  else {
    // ALLE hasher må stemme: npm godtar en tarball som matcher en hvilken som helst av dem.
    const [ours, theirs] = [integrityParts(p.integrity), integrityParts(dist["integrity"])];
    const accepted = new Set(theirs.map(([algorithm, value]) => `${algorithm}-${value}`));
    const comparable = ours.filter(([algorithm]) => algorithm !== "" && theirs.some(([other]) => other === algorithm));
    if (comparable.some(([algorithm, value]) => !accepted.has(`${algorithm}-${value}`))) report("integrity_mismatch", "rejected", "lockfilens integritet er IKKE registerets for samme versjon");
    else if (comparable.length === 0 || comparable.length < ours.length) report("integrity_unverifiable", "owner_review", "lockfilen har en hash registeret ikke kan bekrefte (ingen felles algoritme, eller en ekstra del)");
  }
  if (typeof dist["tarball"] !== "string" || !dist["tarball"].startsWith(`${REGISTRY}/`)) report("tarball_host_unexpected", "rejected", "tarballen hentes ikke fra det offentlige registeret");

  const time = isRecord(doc["time"]) ? doc["time"] : {};
  const published = timeOf(time[p.version]);
  if (published === null) report("publish_time_unknown", "owner_review", "publiseringstidspunktet er ukjent");
  else if (now - published < MIN_VERSION_AGE_DAYS * DAY_MS) report("version_too_new", "owner_review", `versjonen er publisert for mindre enn ${MIN_VERSION_AGE_DAYS} dager siden`);
  const created = timeOf(time["created"]) ?? published;
  if (created !== null && now - created < MIN_PACKAGE_AGE_DAYS * DAY_MS) report("package_too_new", "owner_review", `pakken er opprettet for mindre enn ${MIN_PACKAGE_AGE_DAYS} dager siden`);
  if (hasInstallScript(manifest)) report("install_script", "owner_review", "versjonen kjører kode ved installasjon (se også porten install-scripts)");
  if (typeof manifest["deprecated"] === "string" ? manifest["deprecated"] !== "" : manifest["deprecated"] !== undefined) report("deprecated", "owner_review", "versjonen er merket avviklet i registeret");

  const previous = published === null ? null : previousManifest(doc["versions"], time, p.version, published);
  if (previous === null) return;
  const [was, is] = [publisherOf(previous), publisherOf(manifest)];
  if (was !== null && was !== is) report("publisher_changed", "owner_review", "versjonen er publisert av en annen konto enn forrige versjon");
  if (hasProvenance(previous) && !hasProvenance(manifest)) report("provenance_lost", "owner_review", "forrige versjon hadde proveniens-attestering, denne har ingen");
}

const SEVERITIES = ["info", "low", "moderate", "high", "critical"];
const ADVISORY_URL = /^https:\/\/github\.com\/advisories\/GHSA(?:-[0-9a-z]{4}){3}$/;
const RANGE = /^[0-9A-Za-z<>=.^~*|\s+-]{1,100}$/;

/** Ett råd → tall-id, alvorlighet fra en fast liste, evt. GitHub-rådets URL. Fritekst (tittel m.m.) leses aldri. */
function advisoryLine(raw: unknown): { id: string; detail: string } {
  const a = isRecord(raw) ? raw : {};
  const id = Number.isSafeInteger(a["id"]) ? String(a["id"]) : "ukjent";
  const severity = typeof a["severity"] === "string" && SEVERITIES.includes(a["severity"]) ? a["severity"] : "ukjent";
  const range = typeof a["vulnerable_versions"] === "string" && RANGE.test(a["vulnerable_versions"]) ? `, sårbare versjoner ${a["vulnerable_versions"].replace(/\s+/g, " ")}` : "";
  const url = typeof a["url"] === "string" && ADVISORY_URL.test(a["url"]) ? `, ${a["url"]}` : "";
  return { id, detail: `ubekreftet sårbarhetsråd (alvorlighet ${severity}${range}${url}); verifiser mot primærkilden før beslutning` };
}

/** Masseoppslagets svar: et kart fra navn vi spurte om til en liste med råd (et navn uten råd utelates). Alt annet, også en feilmelding med HTTP 200, er ukjent form og aldri «ingen råd». */
const isAdvisoryMap = (data: unknown, asked: ReadonlyMap<string, unknown>): data is Record<string, unknown[]> => isRecord(data) && Object.entries(data).every(([name, list]) => asked.has(name) && Array.isArray(list));

export async function evaluateRisk(input: { added: readonly NewPackage[]; integrityChanged: readonly string[]; knownNames: ReadonlySet<string>; source: RegistrySource; now: Date }): Promise<RiskReport> {
  const findings: RiskFinding[] = [];
  const add = (code: string, severity: RiskFinding["severity"], detail: string): void => { findings.push({ code, severity, detail }); };
  for (const key of input.integrityChanged) {
    const at = key.lastIndexOf("@");
    const id = idOf(key.slice(0, at), key.slice(at + 1));
    add(`integrity_changed:${id}`, "rejected", `${id}: integriteten er endret for samme navn og versjon (innholdet er byttet, eller lockfilen er tuklet med)`);
  }

  const lookups = new Map<string, Lookup>();
  const query = new Map<string, string[]>();
  for (const p of input.added) {
    const id = idOf(p.name, p.version);
    const report = (rule: string, severity: RiskFinding["severity"], detail: string): void => add(`${rule}:${id}`, severity, `${id}: ${detail}`);
    if (p.unpinned === true) {
      report("bundled_unpinned", "owner_review", "løftet avhengighet i en bundlet pakke, uten egen kilde og hash: npm henter den fra registeret uten integritetskontroll når pakkens tarball ikke har den; kontroller tarballen");
      if (p.integrity === "") continue;
    }
    if (!p.registry || !SEMVER.test(p.version) || !NAME.test(p.name)) {
      report("not_registry_entry", "owner_review", "ikke en vanlig registerpakke: kilden kan ikke kontrolleres mot registeret");
      continue;
    }
    if (!input.knownNames.has(p.name)) for (const popular of lookalikes(p.name)) add(`possible_typosquat:${p.name}~${popular}`, "owner_review", `${p.name} ligner på den mye brukte pakken ${popular}`);
    let lookup = lookups.get(p.name);
    if (lookup === undefined) {
      lookup = await input.source.packument(p.name);
      lookups.set(p.name, lookup);
    }
    packageFindings(p, lookup, input.now.getTime(), report);
    if (lookup.status !== "not_found") query.set(p.name, [...(query.get(p.name) ?? []), p.version]);
  }

  if (query.size > 0) {
    const answer = await input.source.advisories(Object.fromEntries(query));
    if (answer.status === "unavailable") add("advisory_data_unavailable", "owner_review", `sårbarhetsrådene kan ikke hentes (${answer.reason}): ukjent krever eierens vurdering`);
    else if (!isAdvisoryMap(answer.data, query)) add("advisory_data_unavailable", "owner_review", "sårbarhetsrådene har en uventet form: ukjent krever eierens vurdering");
    else {
      for (const [name, versions] of query) {
        const list = Object.hasOwn(answer.data, name) ? (answer.data[name] as unknown[]) : [];
        for (const version of versions) {
          for (const raw of list.slice(0, 50)) {
            const { id, detail } = advisoryLine(raw);
            add(`advisory_unverified:${idOf(name, version)}:${id}`, "owner_review", `${idOf(name, version)}: ${detail}`);
          }
        }
      }
    }
  }
  findings.sort((a, b) => byString(a.code, b.code));
  return { findings, checked: input.added.map((p) => idOf(p.name, p.version)), looked_up: [...lookups.keys()].sort(byString) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Kilder og kommandolinje

/** Et lagret øyeblikksbilde i samme form som registeret (`null` = «finnes ikke»; en pakke som mangler i bildet er ukjent). */
export function snapshotSource(text: string): RegistrySource {
  const doc = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  if (!isRecord(doc) || doc["schema"] !== SNAPSHOT_SCHEMA || !isRecord(doc["packages"]) || (doc["advisories"] !== null && !isRecord(doc["advisories"]))) {
    throw new Error(`øyeblikksbildet må være { schema: "${SNAPSHOT_SCHEMA}", packages: {...}, advisories: {...} | null }`);
  }
  const packages = doc["packages"];
  const advisories = doc["advisories"];
  return {
    packument: async (name) => (!Object.hasOwn(packages, name) ? { status: "unavailable", reason: "ikke i øyeblikksbildet" } : packages[name] === null ? { status: "not_found" } : { status: "ok", doc: packages[name] }),
    advisories: async () => (advisories === null ? { status: "unavailable", reason: "ikke i øyeblikksbildet" } : { status: "ok", data: advisories })
  };
}

const noSource: RegistrySource = {
  packument: async () => ({ status: "unavailable", reason: "ingen registerkilde (--fetch eller --snapshot)" }),
  advisories: async () => ({ status: "unavailable", reason: "ingen registerkilde" })
};

function lockInputs(ref: string | "WORKTREE", cwd: string): LockInputs {
  const files = ref === "WORKTREE" ? listPresentFiles(cwd) : listFiles(ref, cwd);
  const read = (path: string): string => {
    const text = readAt(ref, path, cwd);
    if (text === null) throw new Error(`${path}: finnes ikke`);
    return text;
  };
  return {
    lockfile: files.includes("pnpm-lock.yaml") ? read("pnpm-lock.yaml") : null,
    npmLockfiles: Object.fromEntries(files.filter((f) => isNpmLockfile(f) && !isTestPath(f)).map((f) => [f, read(f)]))
  };
}

const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const printable = (text: string): string => censorUrls(text).replace(UNPRINTABLE, "?").split("##[").join("##(");
const USAGE = "Bruk: node --experimental-transform-types ops/supply/risk.ts [--cwd <mappe>] [--base <ref>] [--head <ref>] (--fetch | --snapshot <fil>) [--json]";

export async function run(argv: readonly string[]): Promise<number> {
  try {
    const opts: { cwd: string; base: string; head: string | "WORKTREE"; fetch: boolean; snapshot: string | null; json: boolean } = { cwd: process.cwd(), base: "origin/main", head: "WORKTREE", fetch: false, snapshot: null, json: false };
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i] as string;
      if (flag === "--fetch") opts.fetch = true;
      else if (flag === "--json") opts.json = true;
      else {
        const value = argv[++i];
        if (value === undefined || value === "") throw new Error(`${flag} mangler verdi. ${USAGE}`);
        if (flag === "--cwd") opts.cwd = value;
        else if (flag === "--base") opts.base = value;
        else if (flag === "--head") opts.head = value;
        else if (flag === "--snapshot") opts.snapshot = value;
        else throw new Error(`ukjent argument: ${flag}. ${USAGE}`);
      }
    }
    if (opts.fetch && opts.snapshot !== null) throw new Error("bruk enten --fetch eller --snapshot, ikke begge");
    const source = opts.snapshot !== null ? snapshotSource(readFileSync(resolve(opts.cwd, opts.snapshot), "utf8")) : opts.fetch ? httpRegistrySource() : noSource;
    const { added, integrityChanged, knownNames } = newPackages(lockInputs(opts.base, opts.cwd), lockInputs(opts.head, opts.cwd));
    if (added.length === 0 && integrityChanged.length === 0) {
      console.log("Ingen nye pakker eller versjoner i lockfilene: ingen registeroppslag.");
      if (opts.json) console.log(JSON.stringify({ exit_code: 0, findings: [], checked: [] }));
      return 0;
    }
    const report = await evaluateRisk({ added, integrityChanged, knownNames, source, now: new Date() });
    for (const f of report.findings) console.log(printable(`${f.severity === "rejected" ? "AVVIST" : "OPPMERKSOMHET"} ${f.code}: ${f.detail}`));
    console.log(printable(`${report.checked.length} ny(e) pakke(r)/versjon(er) kontrollert (klasse E2, eieren godkjenner uansett): ${report.checked.slice(0, 40).join(", ")}${report.checked.length > 40 ? ` (og ${report.checked.length - 40} til)` : ""}`));
    console.log(report.findings.length === 0 ? "Ingen funn." : `${report.findings.length} funn som krever eierens oppmerksomhet.`);
    const exit = report.findings.length > 0 ? 1 : 0;
    if (opts.json) console.log(JSON.stringify({ exit_code: exit, ...report }, (_key, value: unknown) => (typeof value === "string" ? printable(value) : value)));
    return exit;
  } catch (err) {
    console.error(printable(`supply-risk: kunne ikke kjøre: ${(err as Error).message.split("\n")[0] ?? ""}`));
    return 2;
  }
}

if (isDirectRun(process.argv[1], fileURLToPath(import.meta.url))) process.exitCode = await run(process.argv.slice(2));
