import { chmod, chown, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNetworkGuard } from "../lib/netguard.mjs";
import { makeTempDir } from "./support/tmp.mjs";

/**
 * SECFIX11-fix1, F1 (funn A-M1): standard-eieren av vaktfilen er root (uid 0) og er ikke pinnet av noen test uten `ownerUid`.
 * Produksjonskoden kobler `ownerUid` aldri fra konfig (kun `testOverrides.guardOwnerUid`), så `?? 0` ER sikkerhetsgrensen: en vaktfil/katalog som
 * ikke er root-eid skal nektes. Alle andre tester i suiten gir `ownerUid` eksplisitt (= testprosessens uid) og ville ikke merket at standarden ble
 * endret til en annen uid eller til `process.getuid()` (da ville en tjenestebruker-eid fil blitt godtatt i produksjon).
 *
 * `node:fs/promises` er her delvis falsket for stiene under `FAKE_DIR`: eier-uid-ene er da deterministiske uansett hvilken bruker testene kjører som.
 * Alle andre stier går til det ekte filsystemet (siste test).
 */

const fake = vi.hoisted(() => ({
  /** @type {Map<string, { kind: "dir" | "file", uid: number, mode: number, content?: string, handleUid?: number }>} */
  entries: new Map()
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = /** @type {typeof import("node:fs/promises")} */ (await importOriginal());
  const statsOf = (/** @type {{ kind: "dir" | "file", uid: number, mode: number, content?: string }} */ e, /** @type {number} */ uid = e.uid) => ({
    uid, mode: e.mode, size: Buffer.byteLength(e.content ?? ""),
    isSymbolicLink: () => false, isDirectory: () => e.kind === "dir", isFile: () => e.kind === "file"
  });
  return {
    ...actual,
    lstat: async (/** @type {string} */ path, /** @type {never[]} */ ...rest) => {
      const e = fake.entries.get(path);
      if (e === undefined) return actual.lstat(path, ...rest);
      return statsOf(e);
    },
    open: async (/** @type {string} */ path, /** @type {never[]} */ ...rest) => {
      const e = fake.entries.get(path);
      if (e === undefined) return actual.open(path, ...rest);
      return {
        stat: async () => statsOf(e, e.handleUid ?? e.uid),
        read: async (/** @type {Buffer} */ buffer, /** @type {number} */ offset) => {
          const bytes = Buffer.from(e.content ?? "");
          bytes.copy(buffer, offset);
          return { bytesRead: bytes.length };
        },
        close: async () => undefined
      };
    }
  };
});

const FAKE_DIR = "/fake-guard-dir";
const FAKE_FILE = `${FAKE_DIR}/job-network.ok`;
const NOW_MS = 1_800_000_000_000;

/** Oppsett: katalog og fil med gitte eiere/moduser. Innholdet er en fersk, gyldig vaktfil, så ENESTE mulige avvik er eier/modus. */
const setup = (/** @type {{ dirUid?: number, fileUid?: number, handleUid?: number, dirMode?: number, fileMode?: number }} */ { dirUid = 0, fileUid = 0, handleUid, dirMode = 0o755, fileMode = 0o644 } = {}) => {
  fake.entries.clear();
  fake.entries.set(FAKE_DIR, { kind: "dir", uid: dirUid, mode: 0o040000 | dirMode });
  fake.entries.set(FAKE_FILE, {
    kind: "file", uid: fileUid, mode: 0o100000 | fileMode, content: `jarvis-job-network-guard v1 ${Math.floor(NOW_MS / 1000)} jarvis-jobs\n`,
    ...(handleUid !== undefined ? { handleUid } : {})
  });
};
/** Vakt UTEN `ownerUid` (standarden er det som testes). */
const defaultGuard = () => createNetworkGuard({ file: FAKE_FILE, maxAgeMs: 600_000, network: "jarvis-jobs", now: () => NOW_MS });
const outcome = async (/** @type {ReturnType<typeof createNetworkGuard>} */ guard) => guard.assertFresh().then(() => "ok", (/** @type {{ detail?: string }} */ error) => error.detail);

afterEach(() => {
  vi.restoreAllMocks();
  fake.entries.clear();
});

describe("F1 (A-M1): standard-eier av vaktfilen er root, uten at noen test oppgir `ownerUid`", () => {
  it("katalog og fil eid av root (uid 0) godtas med standardinnstilling (dreper mutanten `?? 1`)", async () => {
    setup();
    expect(await outcome(defaultGuard())).toBe("ok");
  });

  it("fil som ikke er root-eid nektes med `wrong_owner` (katalogen er root-eid): ikke bare uid 1, men et utvalg uid-er inkl. tjenestebrukere og nobody", async () => {
    for (const uid of [1, 2, 33, 100, 999, 1000, 10001, 65534, 4294967294]) {
      setup({ fileUid: uid });
      expect(await outcome(defaultGuard()), `fil uid ${uid}`).toBe("wrong_owner");
    }
  });

  it("katalog som ikke er root-eid nektes med `dir_wrong_owner`, også når filen er root-eid", async () => {
    for (const uid of [1, 100, 1000, 10001, 65534]) {
      setup({ dirUid: uid });
      expect(await outcome(defaultGuard()), `katalog uid ${uid}`).toBe("dir_wrong_owner");
    }
  });

  it("eieren leses fra den ÅPNE filen (fstat), ikke bare fra stien: bytter noen filen mellom lstat og open, nektes den", async () => {
    setup({ fileUid: 0, handleUid: 1000 });
    expect(await outcome(defaultGuard())).toBe("wrong_owner");
  });

  it("`process.getuid()` er ALDRI standarden: kjører prosessen som uid 4242 og filene eies av 4242, nektes de (en tjenestebruker-eid vaktfil kan ikke godtas)", async () => {
    const getuid = vi.spyOn(process, "getuid").mockReturnValue(4242);
    setup({ dirUid: 4242, fileUid: 4242 });
    expect(await outcome(defaultGuard())).toBe("dir_wrong_owner");
    setup({ dirUid: 0, fileUid: 4242 });
    expect(await outcome(defaultGuard())).toBe("wrong_owner");
    // og omvendt: er prosessen root men filene ikke det, hjelper det ikke; er prosessen ikke-root og filene root-eid, godtas de
    getuid.mockReturnValue(0);
    setup({ dirUid: 4242, fileUid: 4242 });
    expect(await outcome(defaultGuard())).toBe("dir_wrong_owner");
    getuid.mockReturnValue(4242);
    setup();
    expect(await outcome(defaultGuard())).toBe("ok");
    // standardverdien leses ikke fra prosessen i det hele tatt
    expect(getuid).not.toHaveBeenCalled();
  });

  it("en eksplisitt `ownerUid` (kun tester) overstyrer standarden i begge retninger, og `ownerUid: 0` er det samme som standarden", async () => {
    const guardFor = (/** @type {number} */ ownerUid) => createNetworkGuard({ file: FAKE_FILE, maxAgeMs: 600_000, network: "jarvis-jobs", now: () => NOW_MS, ownerUid });
    setup({ dirUid: 4242, fileUid: 4242 });
    expect(await outcome(guardFor(4242))).toBe("ok");
    expect(await outcome(guardFor(0))).toBe("dir_wrong_owner");
    expect(await outcome(guardFor(4243))).toBe("dir_wrong_owner");
    setup();
    expect(await outcome(guardFor(0))).toBe("ok");
    expect(await outcome(guardFor(4242))).toBe("dir_wrong_owner");
  });

  it("modus er et eget lag: en skrivbar-for-andre fil eller katalog nektes selv når eieren er root", async () => {
    setup({ fileMode: 0o664 });
    expect(await outcome(defaultGuard())).toBe("writable_by_others");
    setup({ dirMode: 0o775 });
    expect(await outcome(defaultGuard())).toBe("dir_writable_by_others");
  });
});

describe("F1 (A-M1): samme krav mot det ekte filsystemet (uten falsk), uten `ownerUid`", () => {
  it("en vaktfil/katalog som ikke er root-eid nektes av eier: som root gjøres filen og så katalogen ikke-root-eid med chown, ellers er katalogen (testbrukerens) det allerede", async () => {
    const dir = await makeTempDir("jr-guard-owner-");
    await chmod(dir, 0o755);
    const file = join(dir, "job-network.ok");
    await writeFile(file, `jarvis-job-network-guard v1 ${Math.floor(Date.now() / 1000)} jarvis-jobs\n`, { mode: 0o644 });
    await chmod(file, 0o644);
    const guard = createNetworkGuard({ file, maxAgeMs: 600_000, network: "jarvis-jobs" });
    if ((process.getuid?.() ?? -1) === 0) {
      expect(await outcome(guard), "root-eid fil og katalog").toBe("ok");
      await chown(file, 1, 1);
      expect(await outcome(guard)).toBe("wrong_owner");
      await chown(dir, 1, 1);
      expect(await outcome(guard)).toBe("dir_wrong_owner");
    } else {
      // katalogen er eid av testbrukeren (ikke root): nektes av eier, aldri godtatt fordi `getuid()` tilfeldigvis er filens eier
      expect(await outcome(guard)).toBe("dir_wrong_owner");
    }
  });
});
