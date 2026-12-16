import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateConfig } from "../lib/config.mjs";
import { createNetworkGuard } from "../lib/netguard.mjs";
import { createHarness } from "./support/harness.mjs";
import { makeTempDir } from "./support/tmp.mjs";

/**
 * SECFIX11 N2 (L-2b): vaktfilen for jobbnettverket. Runneren nekter en jobb (`job_network_guard_stale`, 503) når filen mangler, er for
 * gammel/fra fremtiden, har feil eier/tillatelser, er en symlenke, eller peker på et annet nettverk. Det finnes ingen bryter som slår kravet av.
 */

const UID = process.getuid?.() ?? 0;
const nowS = () => Math.floor(Date.now() / 1000);
/** @type {Awaited<ReturnType<typeof createHarness>>[]} */
let harnesses = [];
afterEach(async () => {
  for (const h of harnesses) await h.close();
  harnesses = [];
});
const harness = async (/** @type {Parameters<typeof createHarness>[0]} */ o) => {
  const h = await createHarness(o);
  harnesses.push(h);
  return h;
};
const tryCreate = (/** @type {Awaited<ReturnType<typeof harness>>} */ h) => h.api({ method: "POST", path: "/v1/jobs", body: { repo: "owner/repo" } });
const expectRefused = async (/** @type {Awaited<ReturnType<typeof harness>>} */ h, /** @type {string} */ reason) => {
  const creates = () => h.fake.calls.filter((c) => c.args[0] === "create").length;
  const before = creates();
  const activeBefore = h.service.manager.activeJobs;
  const r = await tryCreate(h);
  expect(r.status, r.text).toBe(503);
  expect(r.json).toMatchObject({ error: "job_network_guard_stale", detail: reason });
  expect(creates(), "ingen container opprettet").toBe(before);
  expect(h.service.manager.activeJobs).toBe(activeBefore);
};

describe("N2 (L-2b): jobb nektes uten fersk, tillitsverdig vaktfil", () => {
  it("fersk fil med riktig eier, modus og nettverk: jobben opprettes", async () => {
    const h = await harness();
    await expect(h.createJob()).resolves.toMatchObject({ job_id: expect.any(String) });
  });

  it("filen mangler: job_network_guard_stale (missing), også når docker-nettverket ser riktig ut", async () => {
    const h = await harness({ writeGuard: false });
    await expectRefused(h, "missing");
  });

  it("for gammel (eldre enn network_guard_max_age_s): nektes; akkurat innenfor grensen: godtatt", async () => {
    // 400 s: over gulvet (3 x timerintervallet = 360 s, F5.3), under standarden (600 s)
    const h = await harness({ runner: { network_guard_max_age_s: 400 } });
    await h.writeGuard({ epochS: nowS() - 900 });
    await expectRefused(h, "too_old");
    await h.writeGuard({ epochS: nowS() - 380 });
    await expect(h.createJob()).resolves.toMatchObject({ job_id: expect.any(String) });
    await h.writeGuard({ epochS: nowS() - 420 });
    await expectRefused(h, "too_old");
  });

  it("standard maksalder er 10 minutter", async () => {
    const h = await harness();
    expect(h.config.networkGuardMaxAgeS).toBe(600);
    await h.writeGuard({ epochS: nowS() - 660 });
    await expectRefused(h, "too_old");
    await h.writeGuard({ epochS: nowS() - 540 });
    await expect(h.createJob()).resolves.toMatchObject({ job_id: expect.any(String) });
  });

  it("tidsstempel i fremtiden (forfalsket eller klokkeavvik) nektes", async () => {
    const h = await harness();
    await h.writeGuard({ epochS: nowS() + 3600 });
    await expectRefused(h, "in_future");
  });

  it("feil eier: nektes (filen er ikke root-/forventet eid)", async () => {
    const h = await harness({ testOverrides: { guardOwnerUid: UID + 1 } });
    await expectRefused(h, "dir_wrong_owner");
  });

  it("gruppe- eller andre-skrivbar fil nektes; skrivbar katalog nektes", async () => {
    const h = await harness();
    await h.writeGuard({ mode: 0o664 });
    await expectRefused(h, "writable_by_others");
    await h.writeGuard({ mode: 0o646 });
    await expectRefused(h, "writable_by_others");
    await h.writeGuard({ mode: 0o640 }); // ikke skrivbar for andre: lesetillatelse har ingen betydning
    await expect(h.createJob()).resolves.toMatchObject({ job_id: expect.any(String) });
    await chmod(h.guardDir, 0o775);
    await expectRefused(h, "dir_writable_by_others");
    await chmod(h.guardDir, 0o757);
    await expectRefused(h, "dir_writable_by_others");
    await chmod(h.guardDir, 0o755);
    await expect(h.createJob()).resolves.toMatchObject({ job_id: expect.any(String) });
  });

  it("symlenke til en gyldig fil nektes (filen og katalogen)", async () => {
    const h = await harness();
    const real = join(h.root, "real-guard.ok");
    await writeFile(real, `jarvis-job-network-guard v1 ${nowS()} jarvis-jobs\n`, { mode: 0o644 });
    await rm(h.guardFile);
    await symlink(real, h.guardFile);
    await expectRefused(h, "symlink");
    await rm(h.guardFile);
    await h.writeGuard();
    // katalogen byttet ut med en symlenke
    const moved = join(h.root, "guard-real");
    await mkdir(moved, { mode: 0o755 });
    await writeFile(join(moved, "job-network.ok"), `jarvis-job-network-guard v1 ${nowS()} jarvis-jobs\n`, { mode: 0o644 });
    await rm(h.guardDir, { recursive: true, force: true });
    await symlink(moved, h.guardDir);
    await expectRefused(h, "dir_is_symlink");
  });

  it("katalog mangler, filen er en katalog: nektes", async () => {
    const h = await harness();
    await rm(h.guardFile);
    await mkdir(h.guardFile, { mode: 0o755 });
    await expectRefused(h, "not_a_regular_file");
    await rm(h.guardDir, { recursive: true, force: true });
    await expectRefused(h, "dir_missing");
  });

  it("feilformatert, for stor eller for et ANNET nettverk: nektes", async () => {
    const h = await harness();
    await h.writeGuard({ network: "other-net" });
    await expectRefused(h, "network_mismatch");
    for (const raw of ["", "ok\n", `jarvis-job-network-guard v2 ${nowS()} jarvis-jobs\n`, `jarvis-job-network-guard v1 abc jarvis-jobs\n`, `jarvis-job-network-guard v1 ${nowS()} jarvis-jobs\nextra\n`, `jarvis-job-network-guard v1 ${nowS()}  jarvis-jobs\n`]) {
      await h.writeGuard({ raw });
      await expectRefused(h, "malformed");
    }
    await h.writeGuard({ raw: `${"x".repeat(2000)}\n` });
    await expectRefused(h, "too_large");
  });

  it("vaktfilen sjekkes FØR nettverket og før noe opprettes: ingen docker-kall når den er foreldet", async () => {
    const h = await harness({ writeGuard: false });
    const before = h.fake.calls.length;
    await expectRefused(h, "missing");
    expect(h.fake.calls.length).toBe(before);
  });

  it("når filen blir fersk igjen, fungerer neste jobb uten omstart", async () => {
    const h = await harness();
    await h.writeGuard({ epochS: nowS() - 7200 });
    await expectRefused(h, "too_old");
    await h.writeGuard();
    await expect(h.createJob()).resolves.toMatchObject({ job_id: expect.any(String) });
  });

  it("ingen bryter slår kravet av: ukjente konfignøkler nektes, og JobManager kan ikke bygges uten vakt", async () => {
    const base = { version: 1, runner: { network: "jarvis-jobs" } };
    for (const key of ["network_guard_disabled", "network_guard", "skip_network_guard", "require_network_guard"]) {
      expect(() => validateConfig({ ...base, runner: { ...base.runner, [key]: true } }, { require: ["runner"] }), key).toThrow();
    }
    const { JobManager } = await import("../lib/jobs.mjs");
    expect(() => new JobManager({ config: {} })).toThrow(/network_guard_missing/);
  });

  it("konfig: standard filplassering, maksalder-grenser og krav om absolutt sti", async () => {
    const h = await harness();
    const h2 = await harness({ runner: { network_guard_file: undefined } });
    expect(h2.config.networkGuardFile).toBe("/run/jarvis-network-guard/job-network.ok");
    expect(h.config.networkGuardMaxAgeS).toBe(600);
    for (const bad of [59, 120, 359, 3601, 1.5, "600"]) {
      await expect(createHarness({ runner: { network_guard_max_age_s: bad } }), String(bad)).rejects.toThrow();
    }
    await expect(createHarness({ runner: { network_guard_file: "relative/guard.ok" } })).rejects.toThrow();
  });

  it("selve vakten: eier-uid og klokke kan injiseres, og en melding aldri lekker stier", async () => {
    const dir = await makeTempDir("jr-guard-");
    await chmod(dir, 0o755);
    const file = join(dir, "g.ok");
    await writeFile(file, "jarvis-job-network-guard v1 1000 net-a\n", { mode: 0o644 });
    const make = (/** @type {number} */ now, /** @type {number} */ uid = UID) => createNetworkGuard({ file, maxAgeMs: 600_000, network: "net-a", ownerUid: uid, now: () => now });
    await expect(make(1_000_000).assertFresh()).resolves.toBeUndefined();
    await expect(make(1_000_000 + 600_000).assertFresh()).resolves.toBeUndefined();
    await expect(make(1_000_000 + 600_001).assertFresh()).rejects.toMatchObject({ code: "job_network_guard_stale", detail: "too_old" });
    await expect(make(1_000_000 - 61_000).assertFresh()).rejects.toMatchObject({ detail: "in_future" });
    await expect(make(1_000_000 - 59_000).assertFresh()).resolves.toBeUndefined();
    const err = await make(1_000_000, UID + 1).assertFresh().catch((e) => e);
    expect(err.detail).toBe("dir_wrong_owner");
    expect(JSON.stringify(err.detail)).not.toContain(dir);
  });
});
