import { statSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "./support/harness.mjs";

/**
 * SECFIX11-fix2 (delta-review MEDIUM-1): flyttest for den EKTE komposisjonsroten (`createRunnerService` i server.mjs).
 *
 * Enhetstestene av `createNetworkGuard`, `DockerClient` og `redactedDetail` beviser hver hjelper for seg. Her bygges hele tjenesten (ekte HTTP over
 * socket, ekte `git`, fake KUN for docker-daemonen) og kallet går fra den ekte inngangen (`POST /v1/jobs`), så en kobling som faller bort i roten feller en test:
 *
 *  - F1: vaktfilens standard-eier (root) kommer fra `lib/netguard.mjs`, men roten bestemmer om en override sendes videre. Testharnessen sender ALLTID
 *    `guardOwnerUid` (= egen uid), så ingen annen test kjører roten uten den. Her kjøres roten UTEN override, slik produksjonsstien (`main`) gjør.
 *
 * `node:fs/promises` er her delvis falsket: for de to vaktstiene (og BARE dem) rapporterer `lstat` og `fstat` en annen EIER-uid enn disken har, slik at roten kan
 * testes mot «root-eid» uten at testprosessen er root (en vanlig bruker kan ikke chown-e til root). Alt annet (stier, modus, innhold, alle andre filer) går
 * uendret til det ekte filsystemet. Samme teknikk som `network-guard-owner.test.mjs`, men her mot hele tjenesten.
 */

const overlay = vi.hoisted(() => ({
  /** @type {Map<string, number>} sti -> eier-uid som `lstat`/`fstat` skal rapportere */
  uids: new Map()
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = /** @type {typeof import("node:fs/promises")} */ (await importOriginal());
  const asOwnedBy = (/** @type {import("node:fs").Stats} */ stats, /** @type {string} */ path) => {
    const uid = overlay.uids.get(path);
    return uid === undefined ? stats : new Proxy(stats, { get: (target, prop) => (prop === "uid" ? uid : Reflect.get(target, prop, target)) });
  };
  return {
    ...actual,
    lstat: async (/** @type {string} */ path, /** @type {never[]} */ ...rest) => asOwnedBy(await actual.lstat(path, ...rest), String(path)),
    open: async (/** @type {string} */ path, /** @type {never[]} */ ...rest) => {
      const handle = await actual.open(path, ...rest);
      if (!overlay.uids.has(String(path))) return handle;
      return {
        stat: async (/** @type {never[]} */ ...args) => asOwnedBy(await handle.stat(...args), String(path)),
        read: (/** @type {never[]} */ ...args) => handle.read(...args),
        close: () => handle.close()
      };
    }
  };
});

let harnesses = [];
afterEach(async () => {
  overlay.uids.clear();
  await Promise.all(harnesses.map((h) => h.close()));
  harnesses = [];
});
const harness = async (options) => {
  const h = await createHarness(options);
  harnesses.push(h);
  return h;
};
/** Roten UTEN `guardOwnerUid`: `undefined` overstyrer harnessens standard (egen uid), og roten bruker da sin egen standard, som `main()` i produksjon. */
const harnessWithDefaultGuardOwner = (options = {}) => harness({ ...options, testOverrides: { ...(options.testOverrides ?? {}), guardOwnerUid: undefined } });

const createJob = (h) => h.api({ method: "POST", path: "/v1/jobs", body: { repo: "owner/repo" } });
const creates = (h) => h.fake.calls.filter((c) => c.args[0] === "create").length;
const expectCreated = async (h) => {
  const before = creates(h);
  const r = await createJob(h);
  expect(r.status, r.text).toBe(201);
  expect(creates(h), "containeren ble opprettet").toBe(before + 1);
};
const expectRefused = async (h, reason) => {
  const before = creates(h);
  const r = await createJob(h);
  expect(r.status, r.text).toBe(503);
  expect(r.json).toMatchObject({ error: "job_network_guard_stale", detail: reason });
  expect(creates(h), "ingen container opprettet").toBe(before);
};

describe("F1 (MEDIUM-1b): standard-eieren av vaktfilen er root i den ekte komposisjonsroten, uten `guardOwnerUid`-override", () => {
  const OWN_UID = process.getuid?.() ?? 0;
  /** En eier-uid som aldri er root: testprosessens egen, eller en fast verdi når testprosessen selv er root. */
  const SERVICE_UID = OWN_UID !== 0 ? OWN_UID : 4242;

  it("vaktkatalog og vaktfil som rapporteres root-eide (uid 0) godtas: jobben opprettes (dreper en rot-standard som ikke er 0)", async () => {
    const h = await harnessWithDefaultGuardOwner();
    overlay.uids.set(h.guardDir, 0);
    overlay.uids.set(h.guardFile, 0);
    await expectCreated(h);
  });

  it("eid av tjenestebrukeren (prosessens egen uid) nektes: katalogen først (`dir_wrong_owner`), så filen (`wrong_owner`); først når begge er root-eide godtas den (dreper `process.getuid()` som standard)", async () => {
    const h = await harnessWithDefaultGuardOwner();
    overlay.uids.set(h.guardDir, SERVICE_UID);
    overlay.uids.set(h.guardFile, SERVICE_UID);
    await expectRefused(h, "dir_wrong_owner");
    overlay.uids.set(h.guardDir, 0);
    await expectRefused(h, "wrong_owner");
    overlay.uids.set(h.guardFile, 0);
    await expectCreated(h);
  });

  it("ingen annen uid enn 0 er standard: en vaktkatalog eid av uid 1 eller av en ukjent bruker nektes også", async () => {
    const h = await harnessWithDefaultGuardOwner();
    for (const uid of [1, 33, 1000, 65534]) {
      overlay.uids.set(h.guardDir, uid);
      overlay.uids.set(h.guardFile, uid);
      await expectRefused(h, "dir_wrong_owner");
    }
  });

  it("ekte filsystem, ingen falsk: roten uten override godtar vaktkatalogen bare når testprosessen selv er root (som eier den); ellers nektes den med `dir_wrong_owner`", async () => {
    const h = await harnessWithDefaultGuardOwner();
    expect(statSync(h.guardDir).uid, "forutsetning: testharnessen lager vaktkatalogen som den kjørende brukeren").toBe(OWN_UID);
    if (OWN_UID === 0) await expectCreated(h);
    else await expectRefused(h, "dir_wrong_owner");
  });

  it("kontroll: testharnessens egen `guardOwnerUid` (kun via testOverrides) er det som gir 201 for en vanlig bruker, og konfigfilen har ingen nøkkel som kan sette eieren", async () => {
    await expectCreated(await harness());
    await expect(createHarness({ runner: { network_guard_owner_uid: 0 } })).rejects.toThrow();
  });
});
