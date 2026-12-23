import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KillSwitch, type ControlStateReadBound } from "@jarvis/policy";
import { readBrakeState } from "../src/kill-switch-brake.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX4b: lesingen av bryteren har en egen grense (mot en EKTE Postgres, app-rollen). En spørring som henger skal aldri holde en tilkobling i poolen (eller en ventende backend i databasen) og aldri gjøre bryteren
 * ulesbar til prosessen startes på nytt. To lag: `statement_timeout`/`lock_timeout` i transaksjonen (serveren gir opp), og avbrudd fra kallerens side (tilkoblingen ødelegges), også når det aldri kommer noe svar i det hele tatt.
 */
let db: H0Db;
const TENANT = "tenant-sfx4brd";
const OWNER = "person-sfx4brd";
let logSpy: ReturnType<typeof vi.spyOn>;

interface PoolOptions { host: string; port: number; database: string; user: string; password: string }
/** En egen pool mot den samme app-rollen, så testen kan telle tilkoblingene uten støy fra resten av suiten. */
const ownPool = (extra: pg.PoolConfig = {}): pg.Pool => {
  const { host, port, database, user, password } = (db.appPool as unknown as { options: PoolOptions }).options;
  const pool = new pg.Pool({ host, port, database, user, password, max: 1, ...extra });
  pool.on("error", () => undefined);
  return pool;
};
const busy = (pool: pg.Pool): number => pool.totalCount - pool.idleCount;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const until = async (condition: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error("until: tidsavbrudd");
    await sleep(5);
  }
};
/** Utfallet av et løfte, eller «HENGER» om det ikke avgjøres innen fristen (en rød test skal ikke selv henge). */
const settledWithin = (ms: number, promise: Promise<unknown>): Promise<unknown> => Promise.race([promise.then(() => "OK", (error: unknown) => error), sleep(ms).then(() => "HENGER")]);
const bound = (serverTimeoutMs: number, signal: AbortSignal = new AbortController().signal): ControlStateReadBound => ({ signal, serverTimeoutMs });
/** Antall spørringer mot bryter-tabellen som venter på en lås i databasen. */
const lockWaiters = async (): Promise<number> =>
  Number((await db.adminPool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%owner_control_state%'")).rows[0]!.n);

async function setBrake(on: boolean): Promise<void> {
  if (on) {
    await db.adminPool.query(
      `INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'secfix4b-test', $1, now())
       ON CONFLICT (control_kind, control_target) DO UPDATE SET reason = EXCLUDED.reason, changed_at = now()`, [OWNER]);
  } else {
    await db.adminPool.query(`DELETE FROM owner_control_state WHERE control_kind = 'kill_switch' AND control_target = 'GLOBAL'`);
  }
}

/** Kjør `body` mens bryter-tabellen er låst av en annen transaksjon (alle lesinger må vente). */
async function whileLocked(body: () => Promise<void>): Promise<void> {
  const locker = await db.adminPool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query("LOCK TABLE owner_control_state IN ACCESS EXCLUSIVE MODE");
    await body();
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
}

/** Et TCP-mellomledd mot databasen som kan svelge all trafikk uten å lukke noe (et nett som slutter å svare): ingen byte går videre, og ingen får vite det. */
async function blackholeProxy(targetPort: number) {
  let dropping = false;
  let muteAfter: string | undefined;
  const sockets = new Set<Socket>();
  const server = createServer((down) => {
    const up = connect(targetPort, "127.0.0.1");
    for (const socket of [down, up]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
    }
    let muted = false; // svar og avslutning går tapt for denne forbindelsen, spørringene kommer frem
    down.on("data", (chunk) => {
      if (!dropping) up.write(chunk);
      if (muteAfter !== undefined && chunk.includes(muteAfter)) muted = true;
    });
    up.on("data", (chunk) => { if (!dropping && !muted) down.write(chunk); });
    down.on("close", () => { if (!muted) up.destroy(); });
    up.on("close", () => down.destroy());
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const cut = (): void => { for (const socket of sockets) socket.destroy(); };
  return {
    port: (server.address() as AddressInfo).port,
    drop: (on: boolean): void => { dropping = on; },
    /** Etter at klienten har sendt noe som inneholder `text`, går svarene (og forbindelsens avslutning) tapt: serveren får spørringen, klienten hører aldri noe. */
    muteRepliesAfter: (text: string): void => { muteAfter = text; },
    /** Bryter alle forbindelser (databasen starter på nytt / nettet faller). */
    cut,
    close: (): Promise<void> => new Promise<void>((resolve) => {
      cut();
      server.close(() => resolve());
    })
  };
}

beforeAll(async () => {
  db = await startH0Db("sfx4brd");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
}, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);
beforeEach(async () => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await setBrake(false);
});
afterEach(() => { logSpy.mockRestore(); });

describe("SECFIX4b avgrenset lesing av bryteren (database)", () => {
  it("en frisk lesing gir samme svar som før, legger tilkoblingen tilbake og etterlater verken tidsgrenser eller lyttere på den", async () => {
    const pool = ownPool();
    try {
      const killSwitch = new KillSwitch(pool);
      for (let i = 0; i < 4; i += 1) await expect(killSwitch.isActiveDurable(bound(5_000))).resolves.toBe(false);
      await setBrake(true);
      await expect(killSwitch.isActiveDurable(bound(5_000))).resolves.toBe(true);
      await expect(killSwitch.isActiveDurable(), "uten grense: som før").resolves.toBe(true);
      expect([pool.totalCount, busy(pool)]).toEqual([1, 0]);
      const client = await pool.connect();
      try {
        expect(client.listenerCount("error"), "ingen lyttere hoper seg opp").toBe(0);
        expect((await client.query("SHOW statement_timeout")).rows[0]).toEqual({ statement_timeout: "0" });
        expect((await client.query("SHOW lock_timeout")).rows[0]).toEqual({ lock_timeout: "0" });
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it("serveren gir selv opp en lesing som venter på en lås, så ingen backend blir stående", async () => {
    const pool = ownPool();
    try {
      await whileLocked(async () => {
        const outcome = await settledWithin(5_000, new KillSwitch(pool).isActiveDurable(bound(300)));
        expect((outcome as { code?: string }).code, "lock_not_available eller query_canceled").toMatch(/^(55P03|57014)$/);
        expect(await lockWaiters()).toBe(0);
        expect(busy(pool)).toBe(0);
      });
    } finally {
      await pool.end();
    }
  });

  it("avbrudd ødelegger tilkoblingen med en gang, selv om serveren ville ventet lenge, og poolen har plass til neste lesing", async () => {
    const pool = ownPool();
    try {
      await whileLocked(async () => {
        const abort = new AbortController();
        const reading = new KillSwitch(pool).isActiveDurable(bound(60_000, abort.signal));
        await until(() => busy(pool) === 1);
        await sleep(200);
        abort.abort();
        expect(await settledWithin(3_000, reading)).toBeInstanceOf(Error);
        expect(busy(pool), "tilkoblingen er fjernet fra poolen").toBe(0);
      });
      await expect(new KillSwitch(pool).isActiveDurable(bound(5_000))).resolves.toBe(false);
    } finally {
      await pool.end();
    }
  });

  it("avbrudd mens lesingen venter på en ledig tilkobling: den sene tilkoblingen leveres rett tilbake uten å brukes", async () => {
    const pool = ownPool();
    try {
      const held = await pool.connect();
      await whileLocked(async () => {
        const abort = new AbortController();
        const reading = new KillSwitch(pool).isActiveDurable(bound(60_000, abort.signal));
        abort.abort();
        held.release();
        expect(await settledWithin(3_000, reading), "den ble ikke stående og vente på låsen").toBeInstanceOf(Error);
        await until(() => pool.idleCount === 1);
        expect(await lockWaiters()).toBe(0);
      });
    } finally {
      await pool.end();
    }
  });

  it("en forlatt tilkobling holder ingen transaksjon: går svaret og avslutningen tapt i nettet, rydder serveren den selv", async () => {
    const { port } = (db.appPool as unknown as { options: PoolOptions }).options;
    const proxy = await blackholeProxy(port);
    const pool = ownPool({ port: proxy.port });
    const idleInTransaction = async (): Promise<number> =>
      Number((await db.adminPool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'idle in transaction' AND query LIKE '%owner_control_state%'")).rows[0]!.n);
    const untilIdle = async (wanted: number, timeoutMs: number): Promise<void> => {
      for (const end = Date.now() + timeoutMs; (await idleInTransaction()) !== wanted; ) {
        if (Date.now() > end) throw new Error(`aldri ${wanted} ledige transaksjoner`);
        await sleep(20);
      }
    };
    try {
      await expect(new KillSwitch(pool).isActiveDurable(bound(5_000))).resolves.toBe(false);
      proxy.muteRepliesAfter("owner_control_state");
      const abort = new AbortController();
      const reading = new KillSwitch(pool).isActiveDurable(bound(1_500, abort.signal));
      await untilIdle(1, 1_400); // serveren har svart og står i transaksjonen; klienten hører ingenting
      abort.abort();
      expect(await settledWithin(3_000, reading)).toBeInstanceOf(Error);
      await untilIdle(0, 6_000);
    } finally {
      await proxy.close();
      await pool.end();
    }
  });

  it("tilkoblingen ryker mens lesingen pågår: lesingen avvises, tilkoblingen fjernes, og prosessen lever videre", async () => {
    const { port } = (db.appPool as unknown as { options: PoolOptions }).options;
    const proxy = await blackholeProxy(port);
    const pool = ownPool({ port: proxy.port });
    try {
      await expect(new KillSwitch(pool).isActiveDurable(bound(5_000))).resolves.toBe(false);
      proxy.drop(true);
      const reading = new KillSwitch(pool).isActiveDurable(bound(60_000));
      await until(() => busy(pool) === 1);
      await sleep(100);
      proxy.cut();
      expect(await settledWithin(3_000, reading)).toBeInstanceOf(Error);
      await until(() => pool.totalCount === 0);
    } finally {
      await proxy.close();
      await pool.end();
    }
  });

  it("en lesing som aldri får svar (nettet svelger alt): bremsen blir ulesbar innen fristen, tilkoblingen fjernes, og neste lesing virker når nettet er tilbake", async () => {
    const { port } = (db.appPool as unknown as { options: PoolOptions }).options;
    const proxy = await blackholeProxy(port);
    const pool = ownPool({ port: proxy.port });
    try {
      const killSwitch = new KillSwitch(pool);
      await expect(readBrakeState(killSwitch)).resolves.toBe("off");
      expect(pool.totalCount, "en etablert tilkobling").toBe(1);
      proxy.drop(true);
      await expect(readBrakeState(killSwitch), "fail closed").resolves.toBe("unreadable");
      await until(() => pool.totalCount === 0);
      proxy.drop(false);
      await setBrake(true);
      await expect(readBrakeState(killSwitch), "en NY lesing, ikke den døde").resolves.toBe("active");
      await setBrake(false);
      await expect(readBrakeState(killSwitch)).resolves.toBe("off");
    } finally {
      await proxy.close();
      await pool.end();
    }
  }, 30_000);
});
