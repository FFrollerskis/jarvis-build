// Kjøres direkte:
//   node --experimental-transform-types ops/supply/provenance.ts record [--cwd <mappe>] [--ledger <fil>] [--key <privat.pem>] [--image <navn>=sha256:<hex>]... [--artifact <fil>]... [--allow-dirty]
//   node --experimental-transform-types ops/supply/provenance.ts verify [--cwd <mappe>] [--ledger <fil>] [--public-key <pem> [--allow-unsigned]] [--expect-head <hex>] [--current]
//
// WP-EV7: lokal proveniens for det repoet bygger. Hver oppføring er et in-toto-utsagn (SLSA provenance v1-form; INGEN SLSA-nivåpåstand) i en DSSE-konvolutt, evt. signert med Ed25519, i en
// hash-kjedet JSONL-ledger (ignorert av git). Subjekt = SBOM-en av treet og evt. bilder/artefakter; materialer = kildens commit/tre, lockfiler, Dockerfiler, compose og basebildene.
// Hver nyttelast oppgir sin plass i kjeden (løpenummer og hodet foran), og plassen signeres med innholdet: med `--public-key` avsløres fjerning, omordning og gjenbruk av en gammel oppføring selv om hashene
// regnes på nytt. En avkortet hale oppdages BARE mot et hode lagret utenfor ledgeren (`--expect-head`); uten signaturer kan hele kjeden regnes på nytt uten at noe synes.
// Privatnøkkelen må ligge utenfor enhver git-arbeidskopi (lag par med `node ops/security/sign-constitution.mjs keygen`). Ingen nettverk, ingen avhengigheter.
// Exit: 0 = i orden, 1 = funn, 2 = kan ikke kjøre.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectRun } from "../evolution/dependency-check.ts";
// @ts-expect-error -- signeringsverktøyet er en .mjs uten deklarasjonsfil (ligger i det beskyttede ops/security); typene settes under.
import { canonicalize as rawCanonicalize, enclosingGitWorktree as rawEnclosingGitWorktree, fingerprint as rawFingerprint } from "../security/sign-constitution.mjs";
import { DEFAULT_SBOM_PATH, buildSbom, loadSbomInputs, renderSbom, type SbomInputs } from "./sbom.ts";

const canonicalize = rawCanonicalize as (value: unknown) => string;
const enclosingGitWorktree = rawEnclosingGitWorktree as (path: string) => string | null;
const fingerprint = rawFingerprint as (publicKeyPem: string) => string;

/** `dist/` er byggeutdata (ignorert av git og utenfor containment-flaten): SBOM-en navngir test-pakker og hører ikke hjemme blant kildene. */
export const DEFAULT_LEDGER = "dist/supply/provenance.jsonl";
export const PAYLOAD_TYPE = "application/vnd.in-toto+json";
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
const BUILD_TYPE = "urn:jarvis:build:local:v1";
const BUILDER_ID = "urn:jarvis:builder:local";
const SOURCE_URI = "urn:jarvis:source";
const GENESIS = "0".repeat(64);

type Digest = Record<string, string>;
export interface Subject { name: string; digest: Digest }
export interface Material { uri: string; digest: Digest }
export interface Envelope { payloadType: string; payload: string; signatures: { keyid: string; sig: string }[] }
export interface Entry { seq: number; prev: string; hash: string; envelope: Envelope }
export interface LedgerFinding { code: string; detail: string }

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** DSSE «pre-authentication encoding»: det som faktisk signeres (binder innholdstypen til innholdet). */
export function pae(payloadType: string, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType, "utf8")} ${payloadType} ${payload.length} `, "utf8"), payload]);
}

const entryHash = (entry: Pick<Entry, "seq" | "prev" | "envelope">): string => sha256(canonicalize({ seq: entry.seq, prev: entry.prev, envelope: entry.envelope }));

/** Linjene som oppføringer; en linje som ikke kan tolkes blir `null` (et funn, aldri hoppet over). */
function parseEntries(text: string): (Entry | null)[] {
  return text.split("\n").filter((l) => l.trim() !== "").map((line) => {
    try {
      const e = JSON.parse(line) as unknown;
      if (!isRecord(e) || !Number.isSafeInteger(e["seq"]) || typeof e["prev"] !== "string" || typeof e["hash"] !== "string") return null;
      const envelope = e["envelope"];
      if (!isRecord(envelope) || typeof envelope["payload"] !== "string" || typeof envelope["payloadType"] !== "string" || !Array.isArray(envelope["signatures"])) return null;
      return e as unknown as Entry;
    } catch {
      return null;
    }
  });
}

function statementOf(envelope: Envelope): Record<string, unknown> | null {
  if (envelope.payloadType !== PAYLOAD_TYPE) return null;
  try {
    const statement = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8")) as unknown;
    return isRecord(statement) && statement["_type"] === STATEMENT_TYPE && statement["predicateType"] === PREDICATE_TYPE && Array.isArray(statement["subject"]) && isRecord(statement["predicate"]) ? statement : null;
  } catch {
    return null;
  }
}

/** Plassen utsagnet selv oppgir (signert sammen med resten). */
function positionOf(statement: Record<string, unknown>): { seq?: unknown; prev?: unknown } {
  const ledger = (statement["predicate"] as { runDetails?: { metadata?: { ledger?: unknown } } }).runDetails?.metadata?.ledger;
  return isRecord(ledger) ? ledger : {};
}

function signatureIsValid(envelope: Envelope, key: KeyObject, keyid: string): boolean {
  return envelope.signatures.some((s) => isRecord(s) && s["keyid"] === keyid && typeof s["sig"] === "string" && verify(null, pae(envelope.payloadType, Buffer.from(envelope.payload, "base64")), key, Buffer.from(s["sig"], "base64")));
}

/** Med offentlig nøkkel kreves en gyldig signatur på HVER oppføring (ellers kunne signaturene bare strykes og kjeden regnes på nytt); `allowUnsigned` er et uttrykkelig unntak. */
export interface VerifyOptions { publicKeyPem?: string; allowUnsigned?: boolean; expectHead?: string }

export function verifyLedger(text: string, options: VerifyOptions): LedgerFinding[] {
  const findings: LedgerFinding[] = [];
  const add = (code: string, detail: string): void => { findings.push({ code, detail }); };
  const entries = parseEntries(text);
  if (entries.length === 0) add("ledger_empty", "ledgeren har ingen oppføringer");
  const key = options.publicKeyPem === undefined ? null : createPublicKey(options.publicKeyPem);
  const keyid = options.publicKeyPem === undefined ? "" : fingerprint(options.publicKeyPem);
  let prev = GENESIS;
  entries.forEach((entry, index) => {
    const n = index + 1;
    if (entry === null) {
      add(`ledger_parse:${n}`, `linje ${n} er ikke en oppføring`);
      prev = "";
      return;
    }
    if (entry.seq !== n) add(`chain_seq:${n}`, `linje ${n} har nummer ${entry.seq}`);
    if (entry.prev !== prev) add(`chain_prev:${n}`, `linje ${n} peker ikke på oppføringen foran`);
    if (entry.hash !== entryHash(entry)) add(`chain_hash:${n}`, `linje ${n}: innholdet stemmer ikke med hashen`);
    prev = entry.hash;
    const statement = statementOf(entry.envelope);
    if (statement === null) add(`payload_invalid:${n}`, `linje ${n}: innholdet er ikke et proveniensutsagn`);
    else {
      const at = positionOf(statement);
      if (at.seq !== entry.seq || at.prev !== entry.prev) add(`payload_position:${n}`, `linje ${n}: plassen i utsagnet (løpenummer og forrige) stemmer ikke med kjeden`);
    }
    if (key === null) return;
    if (entry.envelope.signatures.length === 0) {
      if (!options.allowUnsigned) add(`signature_missing:${n}`, `linje ${n} er ikke signert`);
    } else if (!signatureIsValid(entry.envelope, key, keyid)) add(`signature_invalid:${n}`, `linje ${n}: ingen gyldig signatur fra den oppgitte nøkkelen`);
  });
  if (options.expectHead !== undefined && entries.at(-1)?.hash !== options.expectHead) add("head_mismatch", "siste oppføring er ikke det forventede hodet (avkortet, omskrevet eller en annen ledger)");
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Treet: kilde, materialer og SBOM

const git = (cwd: string, args: readonly string[]): string => execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();

export interface Tree { commit: string; tree: string; dirty: boolean; sbom: string; materials: Material[] }

function fileMaterials(input: SbomInputs): Material[] {
  const files: Record<string, string> = { "pnpm-lock.yaml": input.lockfile, ...input.npmLockfiles, ...input.dockerfiles, ...input.composeFiles };
  return Object.keys(files).sort().map((path) => ({ uri: `file:${path}`, digest: { sha256: sha256(files[path] as string) } }));
}

export function readTree(cwd: string): Tree {
  const inputs = loadSbomInputs(cwd);
  const { bom } = buildSbom(inputs);
  const commit = git(cwd, ["rev-parse", "HEAD"]);
  const tree = git(cwd, ["rev-parse", "HEAD^{tree}"]);
  const dirty = git(cwd, ["status", "--porcelain", "--untracked-files=normal"]) !== "";
  const images = bom.components.filter((c) => c.type === "container").map((c) => ({ uri: c.purl as string, digest: { sha256: (c.version as string).replace(/^sha256:/, "") } }));
  return { commit, tree, dirty, sbom: renderSbom(bom), materials: [{ uri: SOURCE_URI, digest: { gitCommit: commit, gitTree: tree } }, ...fileMaterials(inputs), ...images] };
}

/** Plassen en oppføring får i kjeden. */
export interface Position { seq: number; prev: string }

export function buildStatement(input: { tree: Tree; subjects: readonly Subject[]; startedOn: string; position: Position }): Record<string, unknown> {
  return {
    _type: STATEMENT_TYPE,
    subject: [{ name: "sbom.cdx.json", digest: { sha256: sha256(input.tree.sbom) } }, ...input.subjects],
    predicateType: PREDICATE_TYPE,
    predicate: {
      buildDefinition: {
        buildType: BUILD_TYPE,
        externalParameters: { source: { gitCommit: input.tree.commit, dirty: input.tree.dirty } },
        resolvedDependencies: input.tree.materials
      },
      runDetails: { builder: { id: BUILDER_ID }, metadata: { startedOn: input.startedOn, ledger: { seq: input.position.seq, prev: input.position.prev } } }
    }
  };
}

export function sealStatement(statement: Record<string, unknown>, privateKeyPem: string | null): Envelope {
  const payload = Buffer.from(canonicalize(statement), "utf8");
  const signatures = privateKeyPem === null ? [] : [{
    keyid: fingerprint(createPublicKey(createPrivateKey(privateKeyPem)).export({ type: "spki", format: "pem" }) as string),
    sig: sign(null, pae(PAYLOAD_TYPE, payload), createPrivateKey(privateKeyPem)).toString("base64")
  }];
  return { payloadType: PAYLOAD_TYPE, payload: payload.toString("base64"), signatures };
}

/** Plassen neste oppføring får. Siste oppføring må kunne kjedes på: en ødelagt ledger utvides aldri. */
function nextPosition(text: string): Position {
  const findings = text.trim() === "" ? [] : verifyLedger(text, {});
  if (findings.length > 0) throw new Error(`ledgeren er ødelagt (${findings[0]?.code}); den utvides ikke`);
  const last = parseEntries(text).at(-1);
  return { seq: (last?.seq ?? 0) + 1, prev: last?.hash ?? GENESIS };
}

/** Sammenligner siste oppføring med treet slik det er nå. */
function currentFindings(text: string, cwd: string): LedgerFinding[] {
  const last = parseEntries(text).at(-1);
  const statement = last ? statementOf(last.envelope) : null;
  if (statement === null) return [{ code: "current_mismatch:ledger", detail: "siste oppføring kan ikke leses" }];
  const tree = readTree(cwd);
  const out: LedgerFinding[] = [];
  const subjects = statement["subject"] as Subject[];
  if (subjects.find((s) => s?.name === "sbom.cdx.json")?.digest?.["sha256"] !== sha256(tree.sbom)) out.push({ code: "current_mismatch:sbom", detail: "treets SBOM er ikke den i oppføringen" });
  const recorded = new Map(((statement["predicate"] as { buildDefinition?: { resolvedDependencies?: Material[] } }).buildDefinition?.resolvedDependencies ?? []).map((m) => [m.uri, canonicalize(m.digest)]));
  const now = new Map(tree.materials.map((m) => [m.uri, canonicalize(m.digest)]));
  for (const uri of new Set([...recorded.keys(), ...now.keys()])) {
    if (recorded.get(uri) !== now.get(uri)) out.push({ code: `current_mismatch:${uri === SOURCE_URI ? "commit" : uri}`, detail: "er ikke det samme som i oppføringen" });
  }
  if (tree.dirty) out.push({ code: "current_mismatch:dirty", detail: "treet har ucommittede endringer" });
  const source = (statement["predicate"] as { buildDefinition?: { externalParameters?: { source?: { dirty?: unknown } } } }).buildDefinition?.externalParameters?.source;
  if (source?.dirty !== false) out.push({ code: "current_mismatch:recorded_dirty", detail: "oppføringen ble laget av et tre med ucommittede endringer og kan ikke gå god for treet" });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Kommandolinje

const IMAGE = /^([a-z0-9][a-z0-9._/-]{0,199})=sha256:([0-9a-f]{64})$/i;
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const printable = (text: string): string => text.replace(UNPRINTABLE, "?").split("##[").join("##(");

interface Options { command: "record" | "verify"; cwd: string; ledger: string | null; key: string | null; publicKey: string | null; images: string[]; artifacts: string[]; allowDirty: boolean; allowUnsigned: boolean; expectHead: string | null; current: boolean }

function parseArgs(argv: readonly string[]): Options {
  const [command, ...rest] = argv;
  if (command !== "record" && command !== "verify") throw new Error("bruk: record | verify (se toppen av fila)");
  const o: Options = { command, cwd: process.cwd(), ledger: null, key: null, publicKey: null, images: [], artifacts: [], allowDirty: false, allowUnsigned: false, expectHead: null, current: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] as string;
    if (flag === "--allow-dirty" && command === "record") o.allowDirty = true;
    else if (flag === "--allow-unsigned" && command === "verify") o.allowUnsigned = true;
    else if (flag === "--current" && command === "verify") o.current = true;
    else {
      const value = rest[++i];
      if (value === undefined || value === "") throw new Error(`${flag} mangler verdi`);
      if (flag === "--cwd") o.cwd = value;
      else if (flag === "--ledger") o.ledger = value;
      else if (flag === "--key" && command === "record") o.key = value;
      else if (flag === "--image" && command === "record") o.images.push(value);
      else if (flag === "--artifact" && command === "record") o.artifacts.push(value);
      else if (flag === "--public-key" && command === "verify") o.publicKey = value;
      else if (flag === "--expect-head" && command === "verify") o.expectHead = value;
      else throw new Error(`ukjent argument: ${flag}`);
    }
  }
  if (o.allowUnsigned && o.publicKey === null) throw new Error("--allow-unsigned gir bare mening sammen med --public-key");
  return o;
}

/** Privatnøkkelen leses bare fra en fil utenfor enhver git-arbeidskopi (følger lenker før kontrollen). */
function readPrivateKey(path: string): string {
  const real = realpathSync(path);
  const inside = enclosingGitWorktree(real);
  if (inside !== null) throw new Error("nekter å bruke en privatnøkkel som ligger i en git-arbeidskopi");
  return readFileSync(real, "utf8");
}

function record(o: Options): number {
  const ledger = resolve(o.cwd, o.ledger ?? DEFAULT_LEDGER);
  const key = o.key === null ? null : readPrivateKey(resolve(o.key));
  const subjects: Subject[] = o.images.map((raw) => {
    const m = IMAGE.exec(raw);
    if (m === null) throw new Error("--image må være <navn>=sha256:<64 hex>");
    return { name: m[1] as string, digest: { sha256: (m[2] as string).toLowerCase() } };
  });
  for (const artifact of o.artifacts) {
    // navnet i oppføringen er relativt til repoet, ellers bare filnavnet: en absolutt sti kan røpe en lokal brukermappe
    const inRepo = relative(resolve(o.cwd), resolve(o.cwd, artifact)).split("\\").join("/");
    subjects.push({ name: inRepo.startsWith("..") || isAbsolute(inRepo) ? basename(artifact) : inRepo, digest: { sha256: sha256(readFileSync(resolve(o.cwd, artifact))) } });
  }
  const tree = readTree(o.cwd);
  if (tree.dirty && !o.allowDirty) throw new Error("treet har ucommittede endringer: commit først (eller --allow-dirty, som merkes i oppføringen)");
  let existing = "";
  try {
    existing = readFileSync(ledger, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const position = nextPosition(existing);
  const envelope = sealStatement(buildStatement({ tree, subjects, startedOn: new Date().toISOString(), position }), key);
  const entry: Entry = { ...position, envelope, hash: entryHash({ ...position, envelope }) };
  mkdirSync(dirname(ledger), { recursive: true });
  mkdirSync(dirname(resolve(o.cwd, DEFAULT_SBOM_PATH)), { recursive: true });
  writeFileSync(resolve(o.cwd, DEFAULT_SBOM_PATH), tree.sbom);
  appendFileSync(ledger, `${existing !== "" && !existing.endsWith("\n") ? "\n" : ""}${JSON.stringify(entry)}\n`);
  console.log(printable(`Oppføring ${entry.seq} skrevet${key === null ? " (USIGNERT)" : " og signert"}; commit ${tree.commit.slice(0, 12)}; hode: ${entry.hash}`));
  return 0;
}

function verifyCommand(o: Options): number {
  const text = readFileSync(resolve(o.cwd, o.ledger ?? DEFAULT_LEDGER), "utf8");
  const findings = verifyLedger(text, {
    ...(o.publicKey === null ? {} : { publicKeyPem: readFileSync(resolve(o.publicKey), "utf8") }),
    allowUnsigned: o.allowUnsigned,
    ...(o.expectHead === null ? {} : { expectHead: o.expectHead })
  });
  if (o.current && findings.length === 0) findings.push(...currentFindings(text, o.cwd));
  for (const f of findings) console.log(printable(`FUNN ${f.code}: ${f.detail}`));
  const entries = parseEntries(text);
  const signed = entries.filter((e) => e !== null && e.envelope.signatures.length > 0).length;
  console.log(printable(findings.length === 0 ? `Ledgeren er i orden: ${entries.length} oppføring(er), ${signed} signert(e)${o.publicKey === null && signed > 0 ? " (signaturer IKKE kontrollert uten --public-key)" : ""}; hode: ${entries.at(-1)?.hash ?? ""}` : `${findings.length} funn.`));
  return findings.length > 0 ? 1 : 0;
}

export function run(argv: readonly string[]): number {
  try {
    const o = parseArgs(argv);
    return o.command === "record" ? record(o) : verifyCommand(o);
  } catch (err) {
    console.error(printable(`provenance: kunne ikke kjøre: ${(err as Error).message.split("\n")[0] ?? ""}`));
    return 2;
  }
}

if (isDirectRun(process.argv[1], fileURLToPath(import.meta.url))) process.exitCode = run(process.argv.slice(2));
