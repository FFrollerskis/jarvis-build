import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { acquireLock } from "../../backup/lib/lock.mjs";

/**
 * WP-EV8 del b: utførerens egen tilstand på verten, UTENFOR repoet. Journalen skrives FØR hvert steg som endrer noe (et avbrudd kan alltid fullføres med `rollback`), lkg.json er en lokal kopi av
 * siste kjente gode tilstand (register nede = rollback virker fortsatt). Ingenting her er hemmelig bortsett fra salten til konfig-hashen (0600, forlater aldri verten).
 */
export class StateError extends Error {
  constructor(code) {
    super(code);
    this.name = "StateError";
    this.code = code;
  }
}

const LOCK_STALE_MS = 3 * 3_600_000;
const HISTORY = "history.jsonl";
/** Journalfasene som betyr at noe KAN være byttet og at `rollback` må kjøres før noe annet. */
export const UNFINISHED_PHASES = Object.freeze(["migrating", "switching", "verifying", "recording", "rolling_back", "rollback_failed"]);

/** Tilstandsmappen kan aldri ligge inne i arbeidskopien (den ville havnet i byggekonteksten og gjort arbeidstreet skittent). */
export function assertOutside(stateDir, repoRoot) {
  const real = (p) => {
    let current = resolve(p);
    const tail = [];
    while (!existsSync(current) && dirname(current) !== current) {
      tail.unshift(current.slice(dirname(current).length + 1));
      current = dirname(current);
    }
    return join(existsSync(current) ? realpathSync(current) : current, ...tail);
  };
  const rel = relative(real(repoRoot), real(stateDir));
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new StateError("state_dir_inside_repo");
}

export function createState({ dir, now = () => new Date() }) {
  const root = resolve(dir);
  const file = (name) => join(root, name);

  const readJson = (name, code) => {
    let text;
    try {
      text = readFileSync(file(name), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new StateError(code);
    }
    try {
      const value = JSON.parse(text);
      if (value === null || typeof value !== "object" || value.version !== 1) throw new Error("shape");
      return value;
    } catch {
      throw new StateError(code);
    }
  };
  const writeJson = (name, value) => {
    const tmp = file(`.${name}.${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file(name));
  };

  return {
    root,
    ensure() {
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        chmodSync(root, 0o700);
      } catch {
        throw new StateError("state_dir_unwritable");
      }
    },
    /** Kun ett utførerløp om gangen på verten. */
    lock() {
      return acquireLock(file("lock"), { staleMs: LOCK_STALE_MS, now });
    },
    journal: () => readJson("journal.json", "journal_unreadable"),
    writeJournal(entry) {
      const value = { version: 1, ...entry, updated_at: now().toISOString() };
      writeJson("journal.json", value);
      appendFileSync(file(HISTORY), `${JSON.stringify({ at: value.updated_at, op: value.op, phase: value.phase, release_id: value.release_id ?? null, git_sha: value.git_sha ?? null, stage: value.stage ?? null, code: value.code ?? null })}\n`, { mode: 0o600 });
      return value;
    },
    lkg: () => readJson("lkg.json", "local_lkg_unreadable"),
    /** Nyeste først; tidligere beholdes (rollback av en LKG-utgivelse trenger forrige når registeret er nede). */
    writeLkg(current) {
      let previous = [];
      try {
        const existing = readJson("lkg.json", "local_lkg_unreadable");
        if (existing) previous = [existing.current, ...(existing.previous ?? [])].filter((entry) => entry && entry.git_sha !== current.git_sha);
      } catch {
        previous = [];
      }
      writeJson("lkg.json", { version: 1, current, previous: previous.slice(0, 5) });
    },
    /** Tilfeldig, vertslokal nøkkel til HMAC-en over det rendrede oppsettet: hashen i registeret kan da aldri gjettes tilbake til en hemmelighet. */
    salt() {
      try {
        return readFileSync(file("salt"), "utf8").trim();
      } catch (error) {
        if (error?.code !== "ENOENT") throw new StateError("salt_unreadable");
      }
      const value = randomBytes(32).toString("hex");
      writeFileSync(file("salt"), `${value}\n`, { mode: 0o600, flag: "wx" });
      return value;
    },
    newTreePath(sha) {
      mkdirSync(file("trees"), { recursive: true, mode: 0o700 });
      return join(file("trees"), `${sha}-${randomBytes(4).toString("hex")}`);
    },
    /** Beholder de `keep` nyeste eksportene (og alle som er oppgitt i `protect`); resten er egne midlertidige data og fjernes. */
    pruneTrees(protect = [], keep = 4) {
      const trees = file("trees");
      if (!existsSync(trees)) return;
      const entries = readdirSync(trees).map((name) => join(trees, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
      for (const path of entries.slice(keep)) if (!protect.includes(path)) rmSync(path, { recursive: true, force: true });
    }
  };
}
