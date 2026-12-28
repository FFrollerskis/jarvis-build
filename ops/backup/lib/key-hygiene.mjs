import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertAgeRecipient } from "./tools.mjs";

/**
 * OPS2b A6: nøkkelhygiene (JARVIS-139). Kun LESING - flytter og sletter aldri noe. Sjekker at den private age-nøkkelen ikke ligger sammen med backupene (backup-, state-, eksportmappe og lokalt
 * off-site-mål: innholdet i små filer; rclone/rsync: kun filNAVN = `PARTIAL`), og at de nyeste manifestene er kryptert til den konfigurerte offentlige nøkkelen. Resultatet er lukkede ord og tall:
 * aldri stier, filnavn eller innhold.
 */
export const MAX_SNIFF_BYTES = 64 * 1024; // en identitetsfil er bitteliten; dumpene er store og hoppes over
export const MAX_DEPTH = 5;
export const MAX_ENTRIES = 20_000;
// Satt sammen ved kjøring, slik at denne filen ikke selv ser ut som en nøkkel.
const SECRET_PREFIX = ["AGE", "SECRET", "KEY", ""].join("-");
const SUSPICIOUS_NAME = /identity|secret|privat|age[-_]?key|^keys?\.txt$|\.(key|pem|agekey|identity)$/i;
const SET_FILE = /(\.dump\.age|^globals\.sql\.age|^manifest\.json\.age|^SHA256SUMS)$/; // våre egne settfiler (en database kan hete «secret»)

export const isSuspiciousName = (name) => !SET_FILE.test(name) && SUSPICIOUS_NAME.test(name);

/** null = kunne ikke leses; «skipped» = ikke en liten vanlig fil. */
function sniff(path, maxBytes) {
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return "skipped";
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, 0);
    return buf.subarray(0, n).toString("latin1").toUpperCase().includes(SECRET_PREFIX) ? "identity" : "clean";
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Innholdssniff av en mappe (symlenker følges aldri). `unknown` når noe ikke kunne leses eller ble avkuttet - aldri en stille «none». */
export function scanDirectory(root, { maxDepth = MAX_DEPTH, maxEntries = MAX_ENTRIES, maxBytes = MAX_SNIFF_BYTES } = {}) {
  let scanned = 0;
  let suspects = 0;
  let entries = 0;
  let incomplete = false;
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
      const hit = sniff(path, maxBytes);
      if (hit === null) incomplete = true;
      else if (hit !== "skipped") scanned += 1;
      if (hit === "identity") suspects += 1;
    }
  };
  walk(root, 1);
  return { result: suspects > 0 ? "detected" : incomplete ? "unknown" : "none", files_scanned: scanned, suspects };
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
 * @param {{ locations: Array<{ location: string, dir: string }>, remoteSink?: object | null, unreadableOffsite?: boolean, identityFile?: string | null, recipient?: string, sets: Array<{ dir: string }> }} input
 *   `remoteSink` = rclone/rsync-adapteren (kun navn); `unreadableOffsite` = off-site er satt opp, men konfigen er ugyldig.
 */
export async function runKeyCheck({ locations, remoteSink = null, unreadableOffsite = false, identityFile = null, recipient, sets }) {
  const results = [];
  for (const { location, dir } of locations) {
    const scan = scanDirectory(resolve(dir));
    if (identityFile !== null && identityInside(dir, identityFile)) {
      scan.suspects = Math.max(scan.suspects, 1);
      scan.result = "detected";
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
    coverage: remoteSink === null && !unreadableOffsite ? "FULL" : "PARTIAL",
    recipient_check: recipients.result,
    manifests_checked: recipients.manifests_checked,
    locations: results
  };
}
