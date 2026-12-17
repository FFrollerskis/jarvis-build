import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";
import { RunnerError } from "./errors.mjs";

/**
 * SECFIX11 N2 (L-2b): vaktfilen for jobbnettverket.
 *
 * `setup-network.sh --check` (kjørt av en systemd-timer som root) skriver en tidsstemplet vaktfil NÅR ALT holder (nettverket er
 * --internal med enable_icc=false, riktig subnett/gateway, INPUT-hoppet ligger først, osv.). Runneren nekter en jobb hvis filen
 * mangler, er for gammel, har feil eier/tillatelser eller er en symlenke. Det finnes INGEN bryter for å slå kravet av.
 *
 * Formatet er én linje: `jarvis-job-network-guard v1 <epoch-sekunder> <nettverksnavn>`. Filen er en TILLITSFLATE: den lages av root
 * og skal verken kunne skrives av tjenestebrukeren eller av andre. Derfor sjekkes både filen og katalogen den ligger i (en katalog
 * tjenesten kan skrive i ville latt den bytte filen). Sjekken er TOCTOU-sikker nok for formålet: filen åpnes med O_NOFOLLOW og
 * eier/modus leses fra den ÅPNE deskriptoren (fstat), ikke fra stien.
 *
 * ÆRLIG GRENSE: vaktfilen beviser at kontrollen BESTOD for høyst `maxAge` siden, ikke at brannmuren er intakt akkurat nå. En flush
 * av reglene rett etter en vellykket sjekk oppdages først når filen eldes ut (vindu opp til `maxAge`, standard 10 minutter).
 */

export const GUARD_MAGIC = "jarvis-job-network-guard v1";
const MAX_GUARD_BYTES = 512;
/** En tidsstempel lenger frem enn dette regnes som ugyldig (klokkeavvik eller forfalskning). */
const MAX_FUTURE_SKEW_S = 60;

/**
 * @param {{ file: string, maxAgeMs: number, network: string, ownerUid?: number, now?: () => number }} options
 * @returns {{ assertFresh: () => Promise<void>, file: string }}
 */
export function createNetworkGuard(options) {
  const { file, maxAgeMs, network } = options;
  const ownerUid = options.ownerUid ?? 0;
  const now = options.now ?? (() => Date.now());

  /** @param {string} reason @returns {never} */
  const stale = (reason) => {
    throw new RunnerError("job_network_guard_stale", 503, reason);
  };

  /** @param {import("node:fs").Stats} st @param {string} prefix */
  const checkTrust = (st, prefix) => {
    if (st.uid !== ownerUid) stale(`${prefix}wrong_owner`);
    if ((st.mode & 0o022) !== 0) stale(`${prefix}writable_by_others`);
  };

  return {
    file,
    async assertFresh() {
      const dir = dirname(file);
      let dirStat;
      try {
        dirStat = await lstat(dir);
      } catch {
        return stale("dir_missing");
      }
      if (dirStat.isSymbolicLink()) stale("dir_is_symlink");
      if (!dirStat.isDirectory()) stale("dir_not_a_directory");
      checkTrust(dirStat, "dir_");

      let pathStat;
      try {
        pathStat = await lstat(file);
      } catch (error) {
        return stale(/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT" ? "missing" : "unreadable");
      }
      if (pathStat.isSymbolicLink()) stale("symlink");
      if (!pathStat.isFile()) stale("not_a_regular_file");

      let handle;
      try {
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        return stale(/** @type {NodeJS.ErrnoException} */ (error).code === "ELOOP" ? "symlink" : "unreadable");
      }
      let text;
      try {
        const st = await handle.stat();
        if (!st.isFile()) stale("not_a_regular_file");
        checkTrust(st, "");
        if (st.size > MAX_GUARD_BYTES) stale("too_large");
        const buffer = Buffer.alloc(MAX_GUARD_BYTES + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > MAX_GUARD_BYTES) stale("too_large");
        text = buffer.subarray(0, bytesRead).toString("utf8");
      } catch (error) {
        if (error instanceof RunnerError) throw error;
        return stale("unreadable");
      } finally {
        await handle.close().catch(() => undefined);
      }

      const match = /^jarvis-job-network-guard v1 ([0-9]{1,12}) ([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\n?$/.exec(text);
      if (match === null) return stale("malformed");
      if (match[2] !== network) stale("network_mismatch");
      const writtenS = Number(match[1]);
      const ageS = now() / 1000 - writtenS;
      if (ageS < -MAX_FUTURE_SKEW_S) stale("in_future");
      if (ageS * 1000 > maxAgeMs) stale("too_old");
    }
  };
}
