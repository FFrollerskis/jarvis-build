import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertAgeRecipient } from "./tools.mjs";

/**
 * OPS2b A6: nøkkelhygiene (JARVIS-139). Kun LESING - flytter og sletter aldri noe. Sjekker at den private age-nøkkelen ikke ligger sammen med backupene (backup-, state-, eksportmappe og lokalt
 * off-site-mål: innholdet i filene - også UTF-16; rclone/rsync: kun filNAVN = `PARTIAL`), og at de nyeste manifestene er kryptert til den konfigurerte offentlige nøkkelen. Det som ikke kan vurderes
 * (ulesbart, for stort, umontert mål, mistenkelig navn uten synlig nøkkel) er `unknown`, aldri `none`. Resultatet er lukkede ord og tall: aldri stier, filnavn eller innhold.
 */
export const MAX_SNIFF_BYTES = 64 * 1024; // en identitetsfil er bitteliten
export const MAX_STREAM_BYTES = 64 * 1024 * 1024; // større filer som IKKE er age-chiffertekst strømmes gjennom
export const MAX_STREAM_TOTAL = 512 * 1024 * 1024; // samlet tak for strømmingen pr. sted
export const MAX_DEPTH = 5;
export const MAX_ENTRIES = 20_000;
// Satt sammen ved kjøring, slik at denne filen ikke selv ser ut som en nøkkel.
const SECRET_PREFIX = ["AGE", "SECRET", "KEY", ""].join("-");
const AGE_HEADERS = Object.freeze(["age-encryption.org/v1", "-----BEGIN AGE ENCRYPTED FILE-----"]); // chiffertekst kan ikke inneholde nøkkelen i klartekst
const SUSPICIOUS_NAME = /identity|secret|privat|age[-_]?key|^keys?\.txt$|\.(key|pem|agekey|identity)$/i;
const SET_FILE = /(\.dump\.age|^globals\.sql\.age|^manifest\.json\.age|^SHA256SUMS)$/; // våre egne settfiler (en database kan hete «secret»)

export const isSuspiciousName = (name) => !SET_FILE.test(name) && SUSPICIOUS_NAME.test(name);

/** NUL fjernes før søket, så UTF-16 (LE/BE) ikke skjuler nøkkelen. */
const normalize = (buf) => buf.toString("latin1").replaceAll("\u0000", "").toUpperCase();

/** Hele filen i biter; halen bæres videre, så et treff over en bitgrense ikke mistes. */
function streamHasKey(fd, size) {
  const chunk = Buffer.alloc(Math.min(size, 1024 * 1024));
  let tail = "";
  for (let at = 0; at < size;) {
    const n = readSync(fd, chunk, 0, chunk.length, at);
    if (n <= 0) break;
    at += n;
    const text = tail + normalize(chunk.subarray(0, n));
    if (text.includes(SECRET_PREFIX)) return true;
    tail = text.slice(-(SECRET_PREFIX.length - 1));
  }
  return false;
}

/** «identity» | «clean» | «ciphertext» (stor age-fil) | «too_large» | «skipped» (ikke en vanlig fil) | null (kunne ikke leses). */
function sniff(path, limits) {
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return "skipped";
    if (st.size > limits.maxBytes) {
      const head = Buffer.alloc(Math.min(st.size, 64));
      readSync(fd, head, 0, head.length, 0);
      if (AGE_HEADERS.some((h) => head.toString("latin1").startsWith(h))) return "ciphertext";
      if (st.size > limits.maxStreamBytes || st.size > limits.budget) return "too_large";
      limits.budget -= st.size;
    }
    return streamHasKey(fd, st.size) ? "identity" : "clean";
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Innholdssniff av en mappe (symlenker følges aldri). `unknown` når noe ikke kunne vurderes eller ble avkuttet - aldri en stille «none». */
export function scanDirectory(root, { maxDepth = MAX_DEPTH, maxEntries = MAX_ENTRIES, maxBytes = MAX_SNIFF_BYTES, maxStreamBytes = MAX_STREAM_BYTES, maxStreamTotal = MAX_STREAM_TOTAL } = {}) {
  let scanned = 0;
  let suspects = 0;
  let named = 0;
  let entries = 0;
  let incomplete = false;
  const limits = { maxBytes, maxStreamBytes, budget: maxStreamTotal };
  const walk = (dir, depth) => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      incomplete = true;
      return;
    }
    for (const entry of list) {
      entries += 1;
      if (entries > maxEntries) {
        incomplete = true;
        return;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= maxDepth) incomplete = true;
        else walk(path, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const hit = sniff(path, limits);
      if (hit === null || hit === "too_large") incomplete = true;
      else if (hit === "identity" || hit === "clean") scanned += 1;
      if (hit === "identity") suspects += 1;
      else if (isSuspiciousName(entry.name)) named += 1;
    }
  };
  walk(root, 1);
  return { result: suspects > 0 ? "detected" : incomplete || named > 0 ? "unknown" : "none", files_scanned: scanned, suspects, suspicious_names: named };
}

/** Ligger den KONFIGURERTE identitetsfilen (den finnes, symlenker løst) inne i mappen? */
export function identityInside(dir, identityFile) {
  try {
    lstatSync(identityFile);
    const rel = relative(realpathSync(dir), realpathSync(identityFile));
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Kun navn (rclone/rsync): en mistenkelig fil i et fjernmål avsløres, men innholdet ses ikke (`PARTIAL`). */
async function scanRemoteNames(sink) {
  const unknown = { result: "unknown", files_scanned: 0, suspects: 0 };
  if (typeof sink?.listNames !== "function") return unknown;
  let listed;
  try {
    listed = await sink.listNames();
  } catch {
    return unknown;
  }
  const suspects = listed.names.filter(isSuspiciousName).length;
  return { result: suspects > 0 ? "detected" : listed.truncated ? "unknown" : "none", files_scanned: listed.names.length, suspects };
}

/** De nyeste (≤3) manifestene må være kryptert til den konfigurerte offentlige nøkkelen (samme avledning som `backup.mjs` skriver). */
export function recipientCheck(recipient, sets) {
  try {
    assertAgeRecipient(recipient);
  } catch {
    return { result: "unknown", manifests_checked: 0 };
  }
  const expected = createHash("sha256").update(recipient).digest("hex").slice(0, 16);
  let checked = 0;
  let mismatch = false;
  let unreadable = false;
  for (const set of sets.slice(-3)) {
    let found = null;
    try {
      found = JSON.parse(readFileSync(join(set.dir, "manifest.json"), "utf8")).recipient_fingerprint;
    } catch {
      found = null;
    }
    if (typeof found !== "string") {
      unreadable = true;
      continue;
    }
    checked += 1;
    if (found !== expected) mismatch = true;
  }
  return { result: mismatch ? "mismatch" : checked === 0 || unreadable ? "unknown" : "match", manifests_checked: checked };
}

/**
 * @param {{ locations: Array<{ location: string, dir: string, marker?: string }>, remoteSink?: object | null, unreadableOffsite?: boolean, identityFile?: string | null, recipient?: string, sets: Array<{ dir: string }> }} input
 *   `marker` = filen som beviser at målet er montert (lokalt off-site-mål); `remoteSink` = rclone/rsync-adapteren (kun navn); `unreadableOffsite` = off-site er satt opp, men konfigen er ugyldig.
 */
export async function runKeyCheck({ locations, remoteSink = null, unreadableOffsite = false, identityFile = null, recipient, sets }) {
  const results = [];
  let unmounted = false;
  for (const { location, dir, marker } of locations) {
    const scan = scanDirectory(resolve(dir));
    if (identityFile !== null && identityInside(dir, identityFile)) {
      scan.suspects = Math.max(scan.suspects, 1);
      scan.result = "detected";
    }
    if (marker !== undefined && !existsSync(join(dir, marker))) {
      unmounted = true; // en umontert disk er en tom mappe: «ingenting funnet» beviser ingenting
      if (scan.result === "none") scan.result = "unknown";
    }
    results.push({ location, method: "content", ...scan });
  }
  if (remoteSink !== null) results.push({ location: "offsite_remote", method: "names", ...(await scanRemoteNames(remoteSink)) });
  if (unreadableOffsite) results.push({ location: "offsite_remote", method: "names", result: "unknown", files_scanned: 0, suspects: 0 });
  const detectedIn = results.filter((r) => r.result === "detected").map((r) => r.location);
  const recipients = recipientCheck(recipient, sets);
  return {
    key_colocation: detectedIn.length > 0 ? "detected" : results.some((r) => r.result === "unknown") ? "unknown" : "none",
    detected_in: detectedIn,
    coverage: remoteSink === null && !unreadableOffsite && !unmounted ? "FULL" : "PARTIAL",
    recipient_check: recipients.result,
    manifests_checked: recipients.manifests_checked,
    locations: results
  };
}
