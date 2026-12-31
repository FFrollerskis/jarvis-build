import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MAX_LOCK_WAITERS, OWNER_COMMAND_COMMIT_BY_MS, OWNER_COMMAND_LOCK_WAIT_MS, withDomainAdvisoryLocks, withOwnerCommandLocks } from "../src/advisory-lock.ts";

/**
 * D-222: `withDomainAdvisoryLocks()` sin `finally`-blokk hadde
 * `.catch(() => undefined)` rundt `pg_advisory_unlock` - en unlock-feil
 * forsvant sporløst OG den pooled klienten ble likevel returnert til poolen
 * via `client.release()`, med session-nivå-låsen fortsatt holdt av
 * akkurat den underliggende tilkoblingen. Denne suiten fantes ikke
 * tidligere - selve unlock-feil-stien var utestet.
 */
let PORT = 0;
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let epg: InstanceType<typeof EmbeddedPostgres>;
let pool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pgadvlock-"));
  const leasedPostgres = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  epg = leasedPostgres.postgres;
  PORT = leasedPostgres.port;
  stopEmbeddedPostgres = leasedPostgres.stop;
  await epg.createDatabase("jarvis_test");
  pool = createPool({ host: "127.0.0.1", port: PORT, database: "jarvis_test", user: "postgres", password: "pw" });
  // Teardown-race (embedded-PG): server-terminert klient skal aldri bli uncaught.
  pool.on("error", () => undefined);
}, 120_000);

afterAll(async () => { await pool?.end(); await stopEmbeddedPostgres?.(); }, 120_000);

describe("D-222: withDomainAdvisoryLocks() sitt unlock-feil-sikkerhetsnett", () => {
  it("en unlock-feil logges strukturert (domain+error) OG låsen frigis likevel reelt (ekte unlock kjøres FØR simulert feil returneres)", async () => {
    const domain = "d222-test-domain";
    const faultyPool = {
      connect: async () => {
        const client = await pool.connect();
        const originalQuery = client.query.bind(client);
        // @ts-expect-error - test-only monkeypatch: kun pg_advisory_unlock rigges, alt annet uendret
        client.query = (...args: unknown[]) => {
          const sql = args[0];
          if (typeof sql === "string" && sql.includes("pg_advisory_unlock")) {
            client.query = originalQuery; // restaurer FØR avvisning
            // Samme TO presisjoner som D-221 (erasure-service.test.ts T/U):
            // (1) `.reject()`, ALDRI `throw` - kildekoden kjeder `.catch()` DIREKTE
            //     på dette kallet, ekte `pg`-klienter kaster aldri synkront.
            // (2) Selve unlocken må FORTSATT faktisk kjøres mot ekte Postgres FØRST -
            //     ellers leveres denne pooled klienten tilbake til `pool` med
            //     session-nivå-låsen fortsatt holdt, som ville korrumpert enhver
            //     senere test som gjenbruker nøyaktig denne tilkoblingen.
            return originalQuery(sql, args[1] as unknown[]).then(
              () => Promise.reject(new Error("simulated_unlock_failure")),
              () => Promise.reject(new Error("simulated_unlock_failure"))
            );
          }
          return originalQuery(...(args as Parameters<typeof originalQuery>));
        };
        return client;
      }
    } as unknown as pg.Pool;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(withDomainAdvisoryLocks(faultyPool, [domain], async () => "ok")).resolves.toBe("ok");

      const line = errorSpy.mock.calls.map(([l]) => l as string).find((l) => l.includes("domain_advisory_unlock_failed"));
      expect(line).toBeDefined();
      const parsed = JSON.parse(line as string) as { msg: string; domain: string; error: string };
      expect(parsed.msg).toBe("domain_advisory_unlock_failed");
      expect(parsed.domain).toBe(domain);
      expect(parsed.error).toContain("simulated_unlock_failure");
    } finally {
      errorSpy.mockRestore();
    }

    // Regresjonsvakt: en ANNEN, senere kjøring for SAMME domene skal ikke
    // blokkeres av en lås som "glemte" å slippe - beviser at den EKTE
    // unlocken faktisk ble utført FØR den simulerte feilen ble returnert
    // (en ekte hengende session-lås ville latt denne henge på ubestemt tid).
    await expect(
      withDomainAdvisoryLocks(pool, [domain], async () => "ok-again")
    ).resolves.toBe("ok-again");
  });

  it("vellykket unlock: INGEN feil logges (regresjonsvakt - fiksen legger ikke til støy på den lykkelige stien)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await withDomainAdvisoryLocks(pool, ["d222-happy-domain"], async () => "ok");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("withOwnerCommandLocks: eierens kommandoer venter begrenset og skriver aldri for sent", () => {
  const BUSY = "domain_lock_busy: ikke utført, prøv igjen";

  it("holder domenelåsen mens `fn` kjører, og etterlater ingen `lock_timeout` på forbindelsen (motorens venting er uendret)", async () => {
    const seen = await withOwnerCommandLocks(pool, ["eier-fri"], async (_, client) => ({
      timeout: (await client.query("SHOW lock_timeout")).rows[0] as { lock_timeout: string },
      free: (await pool.query("SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS free", ["eier-fri"])).rows[0] as { free: boolean }
    }));
    expect(seen).toEqual({ timeout: { lock_timeout: "0" }, free: { free: false } });
  });

  it("holdes låsen av andre: avslag etter fristen, `fn` kjøres aldri; etterpå virker domenet igjen", async () => {
    const holder = await pool.connect();
    const fn = vi.fn(async () => "skrevet");
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('eier-holdt')::bigint)");
      const started = Date.now();
      await expect(withOwnerCommandLocks(pool, ["eier-holdt"], fn)).rejects.toThrow(BUSY);
      expect(Date.now() - started).toBeGreaterThanOrEqual(OWNER_COMMAND_LOCK_WAIT_MS - 100);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext('eier-holdt')::bigint)");
      holder.release();
    }
    expect(fn).not.toHaveBeenCalled();
    await expect(withOwnerCommandLocks(pool, ["eier-holdt"], fn)).resolves.toBe("skrevet");
  }, 30_000);

  it("ingen ledig plass innen fristen: samme avslag", async () => {
    const small = new pg.Pool({ host: "127.0.0.1", port: PORT, database: "jarvis_test", user: "postgres", password: "pw", max: 3 }); // én plass
    small.on("error", () => undefined);
    let release = (): void => undefined;
    const held = withDomainAdvisoryLocks(small, ["eier-plass-motor"], () => new Promise<void>((resolve) => { release = resolve; }));
    const fn = vi.fn(async () => "skrevet");
    try {
      await expect(withOwnerCommandLocks(small, ["eier-plass"], fn)).rejects.toThrow(BUSY);
      expect(fn).not.toHaveBeenCalled();
    } finally {
      release();
      await held;
      await small.end();
    }
  }, 30_000);

  it("en forbindelse som kommer for sent leveres rett tilbake til poolen, og ingenting kjøres", async () => {
    const returned = vi.fn();
    const slow = { connect: () => new Promise((resolve) => setTimeout(() => resolve({ release: returned }), OWNER_COMMAND_LOCK_WAIT_MS + 500)) } as unknown as pg.Pool;
    const fn = vi.fn(async () => "skrevet");
    await expect(withOwnerCommandLocks(slow, ["eier-sen"], fn)).rejects.toThrow(BUSY);
    expect(returned).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(returned).toHaveBeenCalledTimes(1);
    expect(fn).not.toHaveBeenCalled();
  }, 30_000);

  it("en brems venter forbi fristen, på plass og på lås, uten kødgrense, og lander når det blir ledig; alt annet avslås", async () => {
    const small = new pg.Pool({ host: "127.0.0.1", port: PORT, database: "jarvis_test", user: "postgres", password: "pw", max: 3 }); // én plass
    small.on("error", () => undefined);
    let release = (): void => undefined;
    const held = withDomainAdvisoryLocks(small, ["brems-plass"], () => new Promise<void>((resolve) => { release = resolve; }));
    const holder = await pool.connect();
    const ran: string[] = [];
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('brems-holdt')::bigint)");
      // køen fylles helt, så bremsene må inn i tillegg
      const queued = Array.from({ length: MAX_LOCK_WAITERS }, () => withDomainAdvisoryLocks(small, ["brems-koe"], async () => undefined, { waitMs: 60_000 }));
      await expect(withDomainAdvisoryLocks(small, ["brems-koe"], async () => undefined)).rejects.toThrow("domain_lock_busy:queue_full");
      const slotBrake = withOwnerCommandLocks(small, ["brems-plass-eier"], async () => { ran.push("plass"); }, { brake: true });
      const lockBrake = withOwnerCommandLocks(pool, ["brems-holdt"], async (_, client) => { ran.push("lås"); return (await client.query("SHOW lock_timeout")).rows[0]; }, { brake: true });
      await new Promise((resolve) => setTimeout(resolve, OWNER_COMMAND_LOCK_WAIT_MS + 1_000));
      expect(ran).toEqual([]);
      release();
      await holder.query("SELECT pg_advisory_unlock(hashtext('brems-holdt')::bigint)");
      await Promise.all([held, ...queued, slotBrake]);
      await expect(lockBrake).resolves.toEqual({ lock_timeout: "0" });
      expect(ran.sort()).toEqual(["lås", "plass"]);
    } finally {
      release();
      holder.release();
      await small.end();
    }
  }, 60_000);

  it("`assertInTime` slipper gjennom innen fristen og stanser skrivingen etter den, regnet fra kallets start", async () => {
    await expect(withOwnerCommandLocks(pool, ["eier-frist"], async (assertInTime, client) => {
      await assertInTime(client);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + OWNER_COMMAND_COMMIT_BY_MS + 1_000);
      try {
        await assertInTime(client);
      } finally {
        clock.mockRestore();
      }
    })).rejects.toThrow(BUSY);
    const calledAt = Date.now() - OWNER_COMMAND_COMMIT_BY_MS - 1_000;
    await expect(withOwnerCommandLocks(pool, ["eier-frist"], (assertInTime, client) => assertInTime(client), { calledAt })).rejects.toThrow(BUSY);
  });
});
