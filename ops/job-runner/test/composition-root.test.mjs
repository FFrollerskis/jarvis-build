import { statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
 *  - F2: `DockerClient` får `registry` og `scrub` fra roten. Docker-detaljene (stderr fra daemonen) skal være maskert og uten interne stier ut av API-et.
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

/** Falsk hemmelighet, satt sammen under kjøring (ikke leverandørformet). */
const SECRET = ["fake", "token", "for", "test", "9z8y7x"].join("-");
/** Installasjonskatalogen slik roten regner den ut (`resolve(new URL("../../", server.mjs))`); denne filen ligger én katalog dypere. */
const INSTALL_ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const cp = (n) => String.fromCodePoint(n);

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

describe("F2 (MEDIUM-1a): docker-detaljstien gjennom den ekte komposisjonsroten (registeret og stiskjulingen er koblet til DockerClient)", () => {
  const failedCreate = (stderr) => ({ status: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr), timedOut: false, truncated: false, cancelled: false });

  /**
   * Tjenesten med en `dockerExec`-wrapper rundt `h.fake.exec`: `docker create` svarer med status 1 og en gitt stderr, alt annet går til den vanlige fake-dockeren.
   * Hemmeligheten registreres i tjenestens EGET register (`h.registry`, samme som roten gir DockerClient).
   */
  const harnessWithFailingCreate = async (stderrFor) => {
    let h;
    const dockerExec = async (args, opts) => (args[0] === "create" ? failedCreate(stderrFor(h)) : h.fake.exec(args, opts));
    h = await harness({ autoStart: false, dockerExec });
    h.registry.add(SECRET);
    await h.service.start();
    return h;
  };

  it("create feiler med en registrert hemmelighet og interne stier i stderr: 502 container_create_failed, og detail har verken hemmeligheten, jobbkatalogen eller installasjonskatalogen", async () => {
    const h = await harnessWithFailingCreate((self) => `Error response from daemon: ${SECRET} invalid mount ${self.baseDir}/job-x/work and ${INSTALL_ROOT}/ops/job-runner/lib/docker.mjs`);
    const r = await createJob(h);
    expect(r.status, r.text).toBe(502);
    expect(r.json.error).toBe("container_create_failed");
    const detail = String(r.json.detail);
    expect(detail, "hemmeligheten er maskert (registeret er koblet til DockerClient i roten)").not.toContain(SECRET);
    expect(detail).toContain("Error response from daemon: [REDACTED] invalid mount");
    expect(detail, "jobbkatalogen er skjult (scrub er koblet til DockerClient i roten)").not.toContain(h.baseDir);
    expect(detail).toContain("<jobs>/job-x/work");
    expect(detail, "installasjonskatalogen er skjult").not.toContain(INSTALL_ROOT);
    expect(detail).toContain("<runner>/ops/job-runner/lib/docker.mjs");
    // hele svaret og loggen er rene, ikke bare feltet
    expect(r.text).not.toContain(SECRET);
    expect(h.logLines.join("\n")).not.toContain(SECRET);
  });

  it("samme vei for en hemmelighet delt av et usynlig tegn (kontrolltegn, nullbredde, BOM/U+FEFF): limt sammen og maskert gjennom roten", async () => {
    for (const ch of [cp(0x01), cp(0x200b), cp(0xfeff), `${cp(0x01)}${cp(0xfeff)}${cp(0x200b)}`]) {
      const h = await harnessWithFailingCreate(() => `Error: ${SECRET.slice(0, 8)}${ch}${SECRET.slice(8)} avvist`);
      const r = await createJob(h);
      expect(r.status, r.text).toBe(502);
      expect(r.json.detail, `U+${ch.codePointAt(0)?.toString(16).toUpperCase()}`).toBe("Error: [REDACTED] avvist");
    }
  });

  it("detail er kuttet til 200 tegn også gjennom roten, og en hemmelighet som krysser kuttet etterlater ingen prefiks", async () => {
    const h = await harnessWithFailingCreate(() => `${"A".repeat(195)}${SECRET}`);
    const r = await createJob(h);
    expect(r.status, r.text).toBe(502);
    expect(r.json.detail).toBe(`${"A".repeat(195)}[REDA`);
    expect(Array.from(String(r.json.detail))).toHaveLength(200);
  });
});
