import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { SCHEMA_HEAD_RE, sha256File } from "./backup.mjs";
import { SET_NAME_RE } from "./offsite.mjs";
import { setNameMs } from "./retention.mjs";
import { ERROR_CODES, OFFSITE_ADAPTERS, VERIFICATION_KINDS } from "./state.mjs";

/**
 * OPS2b A1: backup-katalogen. `<state>/backup-catalog.jsonl` (kun tilføying, modus 0600), én hendelse per linje i lukket form `{v, seq, at, kind, set, manifest_sha256, detail, prev, hash}`
 * der `hash = sha256(prev + kanonisk JSON av linjen uten hash)`. Restore-punkter og LKG (siste kjente gode) AVLEDES av hendelsene og settene på disk; de lagres ikke.
 *
 * ÆRLIGHET: kjeden er lokal manipulasjonsEVIDENS (redigert, slettet eller omstokket linje; avkortet hale mot `catalog_head` i statusfilen; endret manifest), IKKE en signatur: den som kan skrive i
 * state-mappen kan skrive både kjeden og statusen på nytt. Signering (EV7/MC13b) og off-site-kopi av katalogen er DEFERRED.
 */
export const CATALOG_FILE = "backup-catalog.jsonl";
export const CATALOG_VERSION = 1;
export const GENESIS_PREV = "0".repeat(64);
export const MAX_CATALOG_BYTES = 32 * 1024 * 1024;
export const CATALOG_KINDS = Object.freeze([
  "set_created", "offsite_confirmed", "restore_verified", "restore_failed", "pruned_local", "pruned_offsite",
  "drill", "production_restore_planned", "production_restore_applied", "production_restore_failed"
]);

export class CatalogError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CatalogError";
    this.code = code;
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const AGE_FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}\.age$/;
const FINGERPRINT = /^[0-9a-f]{16}$/;
const VERIFY_SOURCES = Object.freeze(["local", "offsite", "external"]);
const ENTRY_KEYS = Object.freeze(["v", "seq", "at", "kind", "set", "manifest_sha256", "detail", "prev", "hash"]);
const MAX_FILES = 40;

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

/** Deterministisk JSON: sorterte nøkler rekursivt, ingen mellomrom. `undefined`-felt utelates; ikke-endelige tall og ustøttede verdier er en feil. */
export function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("ikke-endelig tall i katalogen");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  throw new TypeError("ustøttet verdi i katalogen");
}

/** Hashen dekker ALT i linjen unntatt `hash` selv; `prev` er i tillegg prefikset. */
export function entryHash(entry) {
  const { v, seq, at, kind, set, manifest_sha256, detail, prev } = entry;
  return sha256Hex(`${prev}${canonicalJson({ v, seq, at, kind, set, manifest_sha256, detail, prev })}`);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Lukket form
// ---------------------------------------------------------------------------------------------------------------------------------------------
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (obj, required, optional = []) => isObj(obj) && required.every((k) => k in obj) && Object.keys(obj).every((k) => required.includes(k) || optional.includes(k));
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isHex64 = (v) => typeof v === "string" && HEX64.test(v);
const isIso = (v) => typeof v === "string" && v.length === 24 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const isAgeFile = (v) => typeof v === "string" && AGE_FILE.test(v);
const isFileEntry = (f) => onlyKeys(f, ["name", "sha256", "size"]) && isAgeFile(f.name) && isHex64(f.sha256) && isCount(f.size);
const isFileList = (files) => Array.isArray(files) && files.length > 0 && files.length <= MAX_FILES && files.every(isFileEntry);

const DETAIL_CHECKS = Object.freeze({
  set_created: (d) => onlyKeys(d, ["created_at", "files", "size_bytes"], ["schema_head", "recipient_fingerprint", "reason"]) && isIso(d.created_at) && isCount(d.size_bytes)
    && isFileList(d.files)
    && (d.schema_head === undefined || (typeof d.schema_head === "string" && SCHEMA_HEAD_RE.test(d.schema_head)))
    && (d.recipient_fingerprint === undefined || (typeof d.recipient_fingerprint === "string" && FINGERPRINT.test(d.recipient_fingerprint)))
    && (d.reason === undefined || d.reason === "pre_restore_safety"),
  offsite_confirmed: (d) => onlyKeys(d, ["adapter", "verification"], ["files"]) && OFFSITE_ADAPTERS.includes(d.adapter) && VERIFICATION_KINDS.includes(d.verification)
    && (d.files === undefined || isFileList(d.files)),
  restore_verified: (d) => onlyKeys(d, ["source"], ["tables", "rows"]) && VERIFY_SOURCES.includes(d.source) && [d.tables, d.rows].every((n) => n === undefined || n === null || isCount(n)),
  restore_failed: (d) => onlyKeys(d, ["source", "code"]) && VERIFY_SOURCES.includes(d.source) && ERROR_CODES.includes(d.code),
  pruned_local: (d) => onlyKeys(d, ["reason"]) && (d.reason === "retention" || d.reason === "observed_missing"),
  pruned_offsite: (d) => onlyKeys(d, ["adapter"]) && OFFSITE_ADAPTERS.includes(d.adapter),
  drill: (d) => onlyKeys(d, []),
  production_restore_planned: (d) => onlyKeys(d, []),
  production_restore_applied: (d) => onlyKeys(d, []),
  production_restore_failed: (d) => onlyKeys(d, [])
});

/** null = linjen har lukket form; ellers hvilket felt som avviker. */
export function entryProblem(e) {
  if (!onlyKeys(e, ENTRY_KEYS)) return "shape";
  if (e.v !== CATALOG_VERSION) return "version";
  if (!Number.isSafeInteger(e.seq) || e.seq < 1) return "seq";
  if (!isIso(e.at)) return "at";
  if (!CATALOG_KINDS.includes(e.kind)) return "kind";
  if (typeof e.set !== "string" || !SET_NAME_RE.test(e.set)) return "set";
  if (e.manifest_sha256 !== null && !isHex64(e.manifest_sha256)) return "manifest_sha256";
  if (!DETAIL_CHECKS[e.kind](e.detail)) return "detail";
  if (!isHex64(e.prev) || !isHex64(e.hash)) return "chain";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Lesing, hode og skriving
// ---------------------------------------------------------------------------------------------------------------------------------------------
/** Kjeden i en katalogtekst. Stopper ved FØRSTE avvik (`problems` har da nøyaktig én årsak); `entries` er de gyldige linjene før den. */
export function parseCatalog(text) {
  const entries = [];
  const lines = text.split("\n");
  const tail = lines.pop(); // en hel fil slutter med linjeskift: `tail` er da tom
  let prev = GENESIS_PREV;
  for (const [i, line] of lines.entries()) {
    const problem = (code) => ({ entries, problems: [{ code, line: i + 1 }] });
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return problem("catalog_line_invalid");
    }
    // Byte-likhet med kanonisk form fanger omformatering, dupliserte nøkler og ukjente felt.
    if (entryProblem(entry) !== null || canonicalJson(entry) !== line) return problem("catalog_line_invalid");
    if (entry.seq !== i + 1) return problem("catalog_seq_gap");
    if (entry.prev !== prev) return problem("catalog_prev_mismatch");
    if (entry.hash !== entryHash(entry)) return problem("catalog_hash_mismatch");
    entries.push(entry);
    prev = entry.hash;
  }
  return { entries, problems: tail === "" ? [] : [{ code: "catalog_tail_incomplete", line: lines.length + 1 }] };
}

/** `exists: false` = ingen katalogfil (ikke en feil i seg selv - `headProblem` avgjør om den burde finnes). */
export function readCatalog(file) {
  const unreadable = { entries: [], problems: [{ code: "catalog_unreadable", line: null }], exists: true };
  let raw;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_CATALOG_BYTES) return unreadable;
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { entries: [], problems: [], exists: false };
    return unreadable;
  }
  return { ...parseCatalog(raw), exists: true };
}

/** `head` = `catalog_head` fra statusfilen. En katalog som er LENGRE enn hodet er i orden (krasj mellom skriving og status); kortere eller en annen linje på samme plass er det ikke. */
export function headProblem(entries, head) {
  if (head === null || head === undefined) return null;
  if (entries.length < head.seq) return "catalog_truncated";
  return entries[head.seq - 1].hash === head.hash ? null : "catalog_head_mismatch";
}

/** Tilfører ÉN linje (O_APPEND, 0600, fsync). Nekter å skrive en hendelse uten lukket form, og å skrive gjennom en symlenke. */
export function appendCatalogEntry(file, { at, kind, set, manifestSha256 = null, detail }, previous) {
  const body = {
    v: CATALOG_VERSION, seq: previous === null ? 1 : previous.seq + 1, at, kind, set, manifest_sha256: manifestSha256, detail, prev: previous === null ? GENESIS_PREV : previous.hash
  };
  const entry = { ...body, hash: entryHash(body) };
  const problem = entryProblem(entry);
  if (problem !== null) throw new CatalogError("catalog_entry_rejected", `hendelsen har ikke lukket form (${problem})`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let st = null;
  try {
    st = lstatSync(file);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (st !== null && !st.isFile()) throw new CatalogError("catalog_unreadable", "katalogstien er ikke en vanlig fil");
  const fd = openSync(file, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // Windows: chmod er i praksis uten virkning
    }
    const bytes = Buffer.from(`${canonicalJson(entry)}\n`, "utf8");
    for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return entry;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Settene på disk
// ---------------------------------------------------------------------------------------------------------------------------------------------
/** SHA-256 av manifest.json (bytene slik de ligger). null hvis den ikke kan leses. */
export function manifestSha256(setDir) {
  try {
    return sha256Hex(readFileSync(join(setDir, "manifest.json")));
  } catch {
    return null;
  }
}

/** `set_created` for et KOMPLETT sett (`listCompleteSets`): manifest-SHA, filer med SHA-256/størrelse, valgfri `schema_head` (kun gyldig filnavnform). `at` = settets egen tid, så en rebuild er deterministisk. */
export function setCreatedFields(set) {
  const manifest = set.manifest;
  const fileOf = (name, sha256) => ({ name, sha256, size: lstatSync(join(set.dir, name)).size });
  const files = [...manifest.databases.map((d) => fileOf(d.file, d.sha256)), fileOf(manifest.globals.file, manifest.globals.sha256)];
  return {
    at: set.createdAt, kind: "set_created", set: set.name, manifestSha256: manifestSha256(set.dir),
    detail: {
      created_at: set.createdAt, size_bytes: set.sizeBytes, files,
      ...(typeof manifest.schema_head === "string" && SCHEMA_HEAD_RE.test(manifest.schema_head) ? { schema_head: manifest.schema_head } : {}),
      ...(typeof manifest.recipient_fingerprint === "string" && FINGERPRINT.test(manifest.recipient_fingerprint) ? { recipient_fingerprint: manifest.recipient_fingerprint } : {})
    }
  };
}

/** Faktaene om det lokale settet for hvert navn (det katalogen kjenner + de komplette på disk): finnes katalogen, er settet komplett, og hva er manifest-SHA-en nå. */
export function localFacts(outDir, names, completeSets) {
  const complete = new Set(completeSets.map((s) => s.name));
  const facts = new Map();
  for (const name of new Set([...names, ...complete])) {
    const dir = join(outDir, name);
    let present = false;
    try {
      present = lstatSync(dir).isDirectory();
    } catch {
      present = false;
    }
    facts.set(name, { present, complete: complete.has(name), manifestSha256: present ? manifestSha256(dir) : null });
  }
  return facts;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Avledet visning
// ---------------------------------------------------------------------------------------------------------------------------------------------
const emptyPoint = (name) => ({
  set: name, created_at: null, manifest_sha256: null, schema_head: null, files: null, size_bytes: null,
  offsite: { confirmed_at: null, pruned: false }, verification: null, last_verified: null, prunedLocal: false, conflict: false
});

/** Referanse-SHA per sett: `set_created` er fasiten; uten den, den første hendelsen som bærer en SHA. */
function referenceShas(entries) {
  const refs = new Map();
  for (const e of entries) if (e.kind === "set_created" && e.manifest_sha256 !== null && !refs.has(e.set)) refs.set(e.set, e.manifest_sha256);
  for (const e of entries) if (e.manifest_sha256 !== null && !refs.has(e.set)) refs.set(e.set, e.manifest_sha256);
  return refs;
}

/** Filsummene hvert sett ble sendt off-site med (SHA-256-bekreftet, ikke slettet siden): nok til å verifisere en fjernkopi uten lokal kopi. Verdiene har formen `verify` forventer. */
export function recordedOffsiteFiles(entries) {
  const out = new Map();
  for (const e of entries) {
    if (e.kind === "pruned_offsite") out.delete(e.set);
    else if (e.kind === "offsite_confirmed" && e.detail.verification === "sha256" && e.detail.files !== undefined) {
      out.set(e.set, { name: e.set, files: e.detail.files, bytes: e.detail.files.reduce((sum, f) => sum + f.size, 0) });
    }
  }
  return out;
}

/**
 * Ett punkt per sett katalogen kjenner (eldst først): hvor det finnes, siste verifisering og merkene `last_known_good` (nyeste med bestått restore-verifisering, intakt integritet og faktisk
 * tilgjengelig) og `lkg_offsite` (samme + off-site-bekreftet). Siste verifiseringshendelse etter TIDSPUNKT vinner. En verifisering fra off-site er selv bevis for at settet finnes der.
 */
export function restorePoints(entries, { local = new Map() } = {}) {
  const refs = referenceShas(entries);
  const points = new Map();
  const point = (name) => {
    let p = points.get(name);
    if (p === undefined) points.set(name, (p = emptyPoint(name)));
    return p;
  };
  const confirm = (p, at) => {
    if (p.offsite.confirmed_at === null || at > p.offsite.confirmed_at) p.offsite.confirmed_at = at;
    p.offsite.pruned = false;
  };
  for (const e of entries) {
    const p = point(e.set);
    p.manifest_sha256 = refs.get(e.set) ?? null;
    if (e.manifest_sha256 !== null && e.manifest_sha256 !== p.manifest_sha256) p.conflict = true;
    if (e.kind === "set_created") {
      p.created_at = e.detail.created_at;
      p.schema_head = e.detail.schema_head ?? null;
      p.files = e.detail.files;
      p.size_bytes = e.detail.size_bytes;
    } else if (e.kind === "offsite_confirmed") {
      confirm(p, e.at);
    } else if (e.kind === "pruned_offsite") {
      p.offsite.pruned = true;
    } else if (e.kind === "pruned_local") {
      p.prunedLocal = true;
    } else if ((e.kind === "restore_verified" || e.kind === "restore_failed") && (p.verification === null || e.at >= p.verification.at)) {
      p.verification = { at: e.at, ok: e.kind === "restore_verified", source: e.detail.source };
      if (e.kind === "restore_verified") {
        p.last_verified = { at: e.at, source: e.detail.source };
        if (e.detail.source === "offsite") confirm(p, e.at);
      }
    }
  }
  const out = [...points.values()].sort((a, b) => (a.set < b.set ? -1 : a.set > b.set ? 1 : 0)).map((p) => {
    const facts = local.get(p.set);
    const state = facts === undefined ? (p.prunedLocal ? "pruned" : "unknown") : facts.present ? "present" : p.prunedLocal ? "pruned" : "missing";
    const intact = !p.conflict && (state !== "present" || (facts.complete && (p.manifest_sha256 === null || facts.manifestSha256 === p.manifest_sha256)));
    const offsiteHeld = p.offsite.confirmed_at !== null && !p.offsite.pruned;
    return {
      set: p.set, created_at: p.created_at, manifest_sha256: p.manifest_sha256, schema_head: p.schema_head, files: p.files, size_bytes: p.size_bytes, local: state,
      offsite: p.offsite, verification: p.verification === null ? "none" : p.verification.ok ? "passed" : "failed", last_verified: p.last_verified, intact,
      available: state === "present" || offsiteHeld, offsite_held: offsiteHeld, last_known_good: false, lkg_offsite: false
    };
  });
  const passed = out.filter((p) => p.verification === "passed" && p.intact);
  const lkg = passed.filter((p) => p.available).at(-1);
  if (lkg !== undefined) lkg.last_known_good = true;
  const lkgOffsite = passed.filter((p) => p.offsite_held).at(-1);
  if (lkgOffsite !== undefined) lkgOffsite.lkg_offsite = true;
  return out;
}

const ageHours = (createdAt, name, now) => {
  const created = createdAt === null ? setNameMs(name) : Date.parse(createdAt);
  return created === null || !Number.isFinite(created) ? null : Math.round(((now.getTime() - created) / 3_600_000) * 100) / 100;
};

/** Sammendraget eksporten (og senere selvdiagnosen) får: aldri filnavn, stier eller tekst. */
export function catalogSummary({ entries, broken, points, now }) {
  if (broken) return { state: "broken", restore_points: null, last_known_good: null, head_seq: null };
  const lkg = points.find((p) => p.last_known_good) ?? null;
  return {
    state: entries.length === 0 ? "empty" : "ok",
    restore_points: points.filter((p) => p.available).length,
    last_known_good: lkg === null ? null : { set: lkg.set, age_hours: ageHours(lkg.created_at, lkg.set, now), offsite: lkg.offsite_held },
    head_seq: entries.length === 0 ? null : entries.at(-1).seq
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Recorderen (tikk-krokene og de eksplisitte kommandoene)
// ---------------------------------------------------------------------------------------------------------------------------------------------
const sourceOf = (restoreVerify) => (restoreVerify.reported_by === "external_verifier" ? "external" : restoreVerify.source ?? "local");

/**
 * Åpner katalogen for tilføying. Er kjeden brutt, halen avkortet eller filen borte mens statusen har et hode, skrives INGENTING (ingen ny kjede i stillhet) og alle kall er uten virkning.
 * Ingen metode kaster: en feil i katalogen skal aldri velte en backup. Idempotent: samme sett/bekreftelse/verifisering føres bare én gang. `onHead` får det nye hodet etter hver linje
 * (tikket legger det i statusfilen).
 */
export function openCatalogRecorder({ file, head = null, log = () => undefined, now = () => new Date(), onHead = () => undefined }) {
  const read = readCatalog(file);
  let problems = read.problems.map((p) => p.code);
  if (problems.length === 0) {
    const atHead = !read.exists && head !== null ? "catalog_missing" : headProblem(read.entries, head);
    if (atHead !== null) problems = [atHead];
  }
  const entries = read.entries;
  let broken = problems.length > 0;
  if (broken) log("error", "catalog_broken", { reason: problems[0], note: "backup-katalogen skrives ikke (avvik fra kjeden eller statusens hode) - kjør `lifecycle.mjs catalog verify`; ingen ny kjede lages i stillhet" });

  const shaOf = (name) => entries.find((e) => e.set === name && e.kind === "set_created")?.manifest_sha256 ?? null;
  const record = (fields) => {
    if (broken) return null;
    try {
      const entry = appendCatalogEntry(file, fields, entries.at(-1) ?? null);
      entries.push(entry);
      onHead({ seq: entry.seq, hash: entry.hash });
      return entry;
    } catch (err) {
      if (err?.code === "catalog_entry_rejected") {
        log("warn", "catalog_entry_rejected", { set: fields.set, kind: fields.kind });
        return null;
      }
      broken = true;
      problems = ["catalog_unreadable"];
      log("error", "catalog_append_failed", { code: err?.code ?? "unknown" });
      return null;
    }
  };

  const recorder = {
    get broken() { return broken; },
    get problems() { return problems; },
    entries,
    record,
    ensureSet(set) {
      if (broken || entries.some((e) => e.set === set.name && e.kind === "set_created")) return null;
      let fields;
      try {
        fields = setCreatedFields(set);
      } catch (err) {
        log("warn", "catalog_set_skipped", { set: set.name, code: err?.code ?? "unreadable" });
        return null;
      }
      return record(fields);
    },
    /** `files` = filene slik de ble sendt (med SHA-256): med dem kan kopien verifiseres senere selv om det lokale settet er borte. En bekreftelse uten dem erstattes av en med. */
    offsiteConfirmed(name, { adapter, verification, files }, at) {
      const last = entries.findLast((e) => e.set === name && (e.kind === "offsite_confirmed" || e.kind === "pruned_offsite"));
      if (last?.kind === "offsite_confirmed" && (files === undefined || (last.detail.files !== undefined && last.detail.verification === verification))) return null;
      return record({ at, kind: "offsite_confirmed", set: name, manifestSha256: shaOf(name), detail: { adapter, verification, ...(files === undefined ? {} : { files }) } });
    },
    verification(name, { ok, source, code, tables, rows, manifestSha256: seen }, at) {
      const kind = ok ? "restore_verified" : "restore_failed";
      if (entries.some((e) => e.set === name && e.kind === kind && e.at === at)) return null;
      const detail = ok ? { source, ...(tables === undefined ? {} : { tables }), ...(rows === undefined ? {} : { rows }) } : { source, code };
      return record({ at, kind, set: name, manifestSha256: seen ?? shaOf(name), detail });
    },
    prunedLocal(name, reason, at = now().toISOString()) {
      return record({ at, kind: "pruned_local", set: name, manifestSha256: shaOf(name), detail: { reason } });
    },
    prunedOffsite(name, adapter, at = now().toISOString()) {
      return record({ at, kind: "pruned_offsite", set: name, manifestSha256: shaOf(name), detail: { adapter } });
    },
    /**
     * Fakta som allerede står i statusen og på disk, ført hvis de mangler. FEIL fra statusen føres ikke (`restore_verify.last_set` kan gjelde et annet sett enn det feilende forsøket).
     */
    sync(status, sets) {
      for (const s of sets) recorder.ensureSet(s);
      const o = status.offsite;
      if (o.last_set !== null && o.last_success_at !== null && OFFSITE_ADAPTERS.includes(o.adapter) && VERIFICATION_KINDS.includes(o.verification)) {
        recorder.offsiteConfirmed(o.last_set, { adapter: o.adapter, verification: o.verification }, o.last_success_at);
      }
      const v = status.restore_verify;
      if (v.state === "ok" && v.last_success_set !== null && v.last_success_at !== null) {
        recorder.verification(v.last_success_set, { ok: true, source: sourceOf(v), tables: v.tables, rows: v.rows }, v.last_success_at);
      }
    }
  };
  return recorder;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// rebuild / verify (eksplisitte kommandoer)
// ---------------------------------------------------------------------------------------------------------------------------------------------
/** Avvik mellom katalogen og settene på disk, uten å hashe filinnholdet (tilstedeværelse, vanlig fil, størrelse, manifest-SHA). */
function setProblems(entries, outDir, sets) {
  const local = localFacts(outDir, entries.map((e) => e.set), sets);
  const problems = [];
  for (const p of restorePoints(entries, { local })) {
    if (p.local === "missing" && p.files !== null) problems.push({ code: "set_missing", set: p.set });
    if (p.local !== "present" || p.files === null) continue;
    if (!p.intact && local.get(p.set).manifestSha256 !== p.manifest_sha256) problems.push({ code: "manifest_mismatch", set: p.set });
    else if (p.files.some((f) => !sameSize(join(outDir, p.set, f.name), f.size))) problems.push({ code: "set_file_mismatch", set: p.set });
    else if (!p.intact) problems.push({ code: "manifest_mismatch", set: p.set });
  }
  return problems;
}

function sameSize(path, size) {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.size === size;
  } catch {
    return false;
  }
}

/**
 * Gjenskaper katalogen fra settene på disk + statusen (deterministisk: samme innhold gir samme linjer). Overskriver ALDRI en linje: en brutt kjede eller avkortet hale gir `ok:false` uten
 * tilføying, og et avvikende sett rapporteres (`ok:false`) men får ingen ny linje. En helt BORTE katalog med et registrert hode krever `acceptLost` (det gamle hodet meldes i `previous_head`).
 */
export function rebuildCatalog({ file, head, outDir, sets, status, now = () => new Date(), log = () => undefined, acceptLost = false }) {
  const read = readCatalog(file);
  const refuse = (reason) => ({ ok: false, reason, created: 0, head: null, previous_head: head, problems: [{ code: reason }], warnings: [] });
  if (read.problems.length > 0) return refuse(read.problems[0].code);
  if (!read.exists && head !== null && !acceptLost) return refuse("catalog_missing");
  if (read.exists) {
    const atHead = headProblem(read.entries, head);
    if (atHead !== null) return refuse(atHead);
  }
  const recorder = openCatalogRecorder({ file, head: read.exists ? head : null, log, now });
  const before = recorder.entries.length;
  recorder.sync(status, sets);
  const problems = [];
  const warnings = [];
  for (const problem of setProblems(recorder.entries, outDir, sets)) {
    if (problem.code !== "set_missing") problems.push(problem);
    else if (sets.length === 0) warnings.push("backup_dir_empty"); // avmontert disk? da er INGENTING observert borte
    else recorder.prunedLocal(problem.set, "observed_missing");
  }
  const last = recorder.entries.at(-1);
  const reason = problems[0]?.code ?? (recorder.broken ? recorder.problems[0] : null);
  return {
    ok: reason === null, reason, created: recorder.entries.length - before,
    head: last === undefined ? null : { seq: last.seq, hash: last.hash }, previous_head: head, problems, warnings: [...new Set(warnings)]
  };
}

/**
 * Lese-kontroll av kjeden, hodet, settene (med full SHA-256 av hver fil på disk) og LKG. Endrer ingenting. `last_known_good`/`lkg_offsite` er null så lenge noe avviker i KJEDEN
 * (et enkelt sett med avvik mister bare sine egne merker).
 */
export async function verifyCatalog({ file, head, outDir, sets }) {
  const read = readCatalog(file);
  const chain = read.problems.map((p) => ({ code: p.code, ...(p.line === null ? {} : { line: p.line }) }));
  if (chain.length === 0) {
    const atHead = !read.exists ? "catalog_missing" : headProblem(read.entries, head);
    if (atHead !== null) chain.push({ code: atHead });
  }
  const entries = chain.length === 0 ? read.entries : [];
  const problems = [...chain, ...(chain.length === 0 ? setProblems(entries, outDir, sets) : [])];
  const local = localFacts(outDir, entries.map((e) => e.set), sets);
  // Innholdet hashes her (ikke i tikket): en fil med samme størrelse men annet innhold avsløres kun slik.
  const points = restorePoints(entries, { local });
  for (const p of points) {
    if (p.local !== "present" || p.files === null || problems.some((x) => x.set === p.set)) continue;
    for (const f of p.files) {
      let actual = null;
      try {
        actual = await sha256File(join(outDir, p.set, f.name));
      } catch {
        actual = null;
      }
      if (actual !== f.sha256) {
        problems.push({ code: "set_file_mismatch", set: p.set });
        const facts = local.get(p.set);
        local.set(p.set, { ...facts, complete: false });
        break;
      }
    }
  }
  const final = restorePoints(entries, { local });
  const mark = (flag) => (chain.length === 0 ? final.find((p) => p[flag])?.set ?? null : null);
  const recorded = new Set(entries.map((e) => e.set));
  const last = entries.at(-1);
  return {
    ok: problems.length === 0, reason: problems[0]?.code ?? null, entries: entries.length, head_seq: last === undefined ? null : last.seq,
    problems, unrecorded_sets: sets.filter((s) => !recorded.has(s.name)).length, last_known_good: mark("last_known_good"), lkg_offsite: mark("lkg_offsite")
  };
}
