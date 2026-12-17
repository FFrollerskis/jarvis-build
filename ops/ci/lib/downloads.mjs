/**
 * WP-OPS2b (B5): skanner for nedlastinger i Dockerfiler som ikke verifiseres, og avstemming mot en ratchet (`config/ci/unverified-downloads.json`).
 *
 * Hva «verifisert» betyr her: samme logiske linje har en `sha256sum -c`/`shasum -c`-kontroll (eller `ADD --checksum=sha256:`). Skanneren kan IKKE se om
 * sjekksummen kommer fra oppstrøms eller er selvberegnet: en selvberegnet sjekksum er en pinning, ikke en verifisering, og må merkes slik i runbooken.
 * Ratchetten krymper bare: en NY uverifisert nedlasting feiler (må enten verifiseres eller føres inn med begrunnelse), og en oppføring som ikke lenger
 * finnes feiler som foreldet (fjern den). Ingen nettverk, ingen kjøring: ren tekstskanning.
 */

export const DOWNLOAD_KINDS = Object.freeze(["download", "git_clone"]);

const URL_RE = /https?:\/\/[^\s"'\\]+/g;
const LOOPBACK = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$)/i;
const SHA_CHECK = /\b(?:sha256sum|shasum(?:\s+-a\s+256)?)\s+(?:-c|--check)\b/;
const COMMIT = /\b[0-9a-f]{40}\b/;

/** Logiske linjer (fortsettelseslinjer med `\` slått sammen; kommentar- og tomme linjer hoppet over) med 1-basert startlinje. */
export function logicalLines(text) {
  const out = [];
  let buffer = null;
  let start = 0;
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (buffer === null) {
      buffer = "";
      start = i + 1;
    }
    const continued = /\\\s*$/.test(raw);
    buffer += (buffer === "" ? "" : " ") + raw.replace(/\\\s*$/, "").trim();
    if (!continued) {
      out.push({ line: start, text: buffer });
      buffer = null;
    }
  }
  if (buffer !== null) out.push({ line: start, text: buffer });
  return out;
}

const cleanUrl = (u) => u.replace(/[;|&)>,]+$/, "");

/** Alle `curl`/`wget`/`ADD <url>`/`git clone`-kilder i en Dockerfile: `{ kind, url, line, verified }` (en per `kind`+`url`; loopback-URL-er er ikke nedlastinger). */
export function scanDownloads(text) {
  const found = new Map();
  const add = (kind, url, line, verified) => {
    const key = `${kind}\n${url}`;
    const prior = found.get(key);
    if (prior === undefined) found.set(key, { kind, url, line, verified });
    else if (!verified) prior.verified = false;
  };
  for (const { line, text: logical } of logicalLines(text)) {
    const addMatch = /^ADD\s+((?:--\S+\s+)*)(https?:\/\/\S+)/i.exec(logical);
    if (addMatch) {
      const url = cleanUrl(addMatch[2]);
      if (!LOOPBACK.test(url)) add("download", url, line, /--checksum=sha256:[0-9a-f]{64}\b/i.test(addMatch[1]));
      continue;
    }
    let rest = logical;
    const clone = /\bgit\s+clone\b[^&;|]*?(https?:\/\/[^\s"'\\]+)/.exec(logical);
    if (clone) {
      const url = cleanUrl(clone[1]);
      if (!LOOPBACK.test(url)) add("git_clone", url, line, COMMIT.test(logical.replace(clone[1], "")));
      rest = logical.replace(clone[1], " ");
    }
    if (/\b(?:curl|wget)\b/.test(rest)) {
      const verified = SHA_CHECK.test(rest);
      for (const url of (rest.match(URL_RE) ?? []).map(cleanUrl)) if (!LOOPBACK.test(url)) add("download", url, line, verified);
    }
  }
  return [...found.values()];
}

/** `fil|kind|url`: ratchetens nøkkel (linjenummer er med vilje ikke med: en redigert Dockerfile skal ikke gi støy). */
export const downloadKey = (entry) => `${entry.file}|${entry.kind}|${entry.url}`;

/**
 * Avstemming: `found` = uverifiserte funn fra skanningen (`{file,kind,url}`), `entries` = ratchetens oppføringer. `unlisted` = nye uverifiserte kilder som mangler i ratchetten;
 * `stale` = oppføringer som ikke lenger finnes (fjern dem, ratchetten krymper); `duplicate` = samme nøkkel to ganger.
 */
export function reconcileRatchet(found, entries) {
  const listed = new Map();
  const duplicate = [];
  for (const e of entries) {
    const key = downloadKey(e);
    if (listed.has(key)) duplicate.push(key);
    listed.set(key, e);
  }
  const seen = new Set(found.map(downloadKey));
  return {
    unlisted: [...seen].filter((k) => !listed.has(k)).sort(),
    stale: [...listed.keys()].filter((k) => !seen.has(k)).sort(),
    duplicate: duplicate.sort()
  };
}

const ENTRY_KEYS = ["file", "kind", "url", "pinned_by", "status", "reason"];

/** Lukket form for en ratchet-oppføring og for hele filen. Tom liste = gyldig. */
export function ratchetProblems(doc) {
  const problems = [];
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return ["ratchet: ikke et objekt"];
  for (const key of Object.keys(doc)) if (!["schema", "comment", "entries"].includes(key)) problems.push(`ratchet: ukjent nøkkel ${JSON.stringify(key)}`);
  if (doc.schema !== "ci-unverified-downloads/v1") problems.push("ratchet: schema må være ci-unverified-downloads/v1");
  if (typeof doc.comment !== "string" || doc.comment.length < 40) problems.push("ratchet: comment mangler (minst 40 tegn)");
  if (!Array.isArray(doc.entries)) return [...problems, "ratchet: entries må være en liste"];
  doc.entries.forEach((e, i) => {
    const at = `entries[${i}]`;
    if (e === null || typeof e !== "object" || Array.isArray(e)) return problems.push(`${at}: ikke et objekt`);
    for (const key of Object.keys(e)) if (!ENTRY_KEYS.includes(key)) problems.push(`${at}: ukjent nøkkel ${JSON.stringify(key)}`);
    for (const key of ENTRY_KEYS) if (typeof e[key] !== "string" || e[key] === "") problems.push(`${at}: ${key} mangler`);
    if (!DOWNLOAD_KINDS.includes(e.kind)) problems.push(`${at}: kind må være en av ${DOWNLOAD_KINDS.join(", ")}`);
    if (e.status !== "PARTIAL") problems.push(`${at}: status må være PARTIAL (aldri VERIFIED)`);
    if (typeof e.reason === "string" && e.reason.length < 40) problems.push(`${at}: reason må begrunne i minst 40 tegn`);
    if (typeof e.url === "string" && !/^https:\/\//.test(e.url)) problems.push(`${at}: url må være https`);
  });
  return problems;
}
