import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * SECFIX11-fix1: testene skal ALDRI skrive til (eller fjerne noe fra) den ekte vaktkatalogen `/run/jarvis-network-guard`. Alle testverdener bruker en
 * katalog under `os.tmpdir()`; dette er et ekstra sikkerhetsnett som FEILER testfilen hvis den ekte katalogen er endret mens testene kjørte.
 *
 * Øyeblikksbildet tar med om katalogen finnes, navnene i den og type/eier/modus per oppføring (katalogen selv inkludert). Det tar IKKE med innhold eller
 * endringstid: på en vert der timeren faktisk går (`jarvis-job-network-check.timer`) skriver den vaktfilen på nytt hvert annet minutt, og det skal ikke
 * gi falsk alarm. Å opprette katalogen, opprette/fjerne en fil (inkl. midlertidige `.guard.*`-filer), bytte filtype eller endre eier/modus fanges.
 */
export const REAL_GUARD_DIR = "/run/jarvis-network-guard";

/** @returns {Promise<{ exists: boolean, entries: Array<{ name: string, type: string, uid: number, mode: number }> }>} */
export async function snapshotRealGuardDir(dir = REAL_GUARD_DIR) {
  /** @type {string[]} */
  let names;
  try {
    names = (await readdir(dir)).sort();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return { exists: false, entries: [] };
    throw error;
  }
  /** @param {string} name @param {import("node:fs").Stats} st */
  const describe = (name, st) => ({ name, type: st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "dir" : "other", uid: st.uid, mode: st.mode });
  const entries = [describe(".", await lstat(dir))];
  for (const name of names) entries.push(describe(name, await lstat(join(dir, name))));
  return { exists: true, entries };
}
