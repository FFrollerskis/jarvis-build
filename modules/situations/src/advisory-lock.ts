import type pg from "pg";

/**
 * Arkitekt-review runde 3 (PR #85) Funn 1+2: den "autoritative transaksjonelle"
 * domene-pause-sjekken fra runde 2 var FORTSATT racy - en SELECT mot
 * `situation_domain_pauses` LÅSER IKKE fraværet av en rad, og selve
 * `gateway.execute()`-kallet skjer UTENFOR claim-transaksjonen (etter at
 * den allerede har committet) - en `pauseDurable()` kunne derfor committe
 * MELLOM sjekken og selve det eksterne kallet, uten noen effekt på et
 * ALLEREDE claimet `actOn()`-forsøk.
 *
 * Denne modulen gir EKTE, tvers-av-prosess GJENSIDIG UTELUKKELSE via
 * Postgres sine session-nivå advisory locks (`pg_advisory_lock`/
 * `pg_advisory_unlock`, nøkkel = `hashtext(domenenavn)`) - IKKE en
 * applikasjons-nivå "sjekk-så-skriv" som alltid kan race. `SituationEngine.
 * actOn()`/`releaseStuckActClaim()` HOLDER låsen for domenet (+ `ALL_DOMAINS`)
 * gjennom HELE sin kritiske seksjon (pause-sjekk -> claim -> selve det
 * eksterne kallet -> persistering), OG `DomainPauseRegistry.pauseDurable()`/
 * `unpauseDurable()` tar SAMME lås FØR de skriver - de to kan derfor ALDRI
 * kjøre samtidig for samme domene: enten er en pause-mutasjon FERDIG (og
 * synlig) FØR en `actOn()` i det hele tatt får lov til å fortsette forbi
 * sin egen pause-sjekk, ELLER en pause-mutasjon MÅ vente til et allerede
 * PÅBEGYNT `actOn()`-forsøk er helt ferdig (uansett utfall) FØR den selv
 * kan committes.
 *
 * Låser TAS ALLTID i SAMME rekkefølge på tvers av ALLE kallesteder (det
 * spesifikke domenet FØRST, deretter `ALL_DOMAINS` - se service.ts/
 * domain-pause.ts) for å gjøre en deadlock STRUKTURELT umulig: ingen kaller
 * venter noensinne på en lås en ANNEN kaller selv holder mens den ØNSKER en
 * lås DENNE kalleren allerede holder.
 *
 * WP-G4 fiks-runde (A-MEDIUM-5, ARVET dødlås): hver kaller holdt ÉN pool-forbindelse for sesjonslåsene - også mens den VENTET på dem. Pool max 10 uten connectionTimeout: noen få samtidige ventere (to
 * `pause_domain` mot én pågående `actOn`) tømte poolen, og `actOn` fikk aldri en forbindelse til sine egne spørringer (reviewer-probe R4: pool på 3 = dødlås). Den delte poolen røres IKKE. I stedet begrenser en
 * PROSESS-LOKAL semafor (per pool) hvor mange kallere som har en forbindelse samtidig til `max(1, floor(poolMax/2) - 1)`; resten venter i en FIFO-kø UTEN forbindelse (begrenset ventetid og køstørrelse: raskt
 * `DomainLockBusyError`, «ikke utført, prøv igjen»; eierens bremser venter uten grense, se `withOwnerCommandLocks`). Selve låsene er uendret blokkerende gjensidig utelukkelse mellom `actOn` og pause/binding. Begrensning (ærlig): semaforen
 * gjelder innen ÉN prosess, og en brems som venter går tapt om prosessen stopper (eieren har da fått «uavklart utfall», aldri «utført»).
 */
export class DomainLockBusyError extends Error {
  constructor(public readonly reason: "wait_timeout" | "queue_full" | "not_executed") {
    super(reason === "not_executed" ? "domain_lock_busy: ikke utført, prøv igjen" : `domain_lock_busy:${reason}`);
    this.name = "DomainLockBusyError";
  }
}

/** Standard ventetid på en plass før `DomainLockBusyError("wait_timeout")`. */
export const DEFAULT_LOCK_WAIT_MS = 30_000;
/**
 * Eierens kommandoer som UTVIDER (binding, gjenoppretting, gjenopptak, frigjøring av claim, fjerning av et unntak) venter høyst så lenge på domenelåsen: plass, forbindelse og selve låsen til sammen. Verktøyfristen (10 s) avbryter IKKE
 * arbeidet bak kallet, så uten en grense kunne autonomien bli videre etter at eieren hadde fått «feilet». BREMSER (`brake`) og motorens egne veier (`actOn`) har ikke denne grensen.
 */
export const OWNER_COMMAND_LOCK_WAIT_MS = 5_000;
/** Seneste commit for en eierkommando, regnet fra kallet startet: annen venting (radlås, forbindelse, revisjonskjeden) skal også ende uten skriving, aldri i en skriving etter verktøyfristen. */
export const OWNER_COMMAND_COMMIT_BY_MS = 8_000;
/** Maks ventere i køen; kall nummer MAX+1 avvises umiddelbart (`queue_full`). */
export const MAX_LOCK_WAITERS = 100;

interface LockWaiter {
  grant: () => void;
  timer?: NodeJS.Timeout;
}
interface LockGate {
  cap: number;
  active: number;
  waiters: LockWaiter[];
}
const gates = new WeakMap<pg.Pool, LockGate>();

/** Kapasiteten for en pool: `max(1, floor(max/2) - 1)` (ukjent størrelse = pg-standard 10). Eksportert for test/diagnostikk. */
export function domainLockCapacity(pool: pg.Pool): number {
  return gateFor(pool).cap;
}

function gateFor(pool: pg.Pool): LockGate {
  let gate = gates.get(pool);
  if (gate === undefined) {
    const max = Number((pool as unknown as { options?: { max?: unknown } }).options?.max);
    const poolMax = Number.isFinite(max) && max > 0 ? max : 10;
    gate = { cap: Math.max(1, Math.floor(poolMax / 2) - 1), active: 0, waiters: [] };
    gates.set(pool, gate);
  }
  return gate;
}

/** Tar en plass (venter UTEN forbindelse hvis full) og gir tilbake frigjøringen. En plass overdras direkte til første ventende (aktiv teller uendret), ellers telles den ned. `waitMs = null` (brems): ingen frist og ingen kødgrense. */
async function acquireSlot(pool: pg.Pool, waitMs: number | null): Promise<() => void> {
  const gate = gateFor(pool);
  const release = (): void => {
    const next = gate.waiters.shift();
    if (next !== undefined) {
      clearTimeout(next.timer);
      next.grant();
    } else {
      gate.active -= 1;
    }
  };
  if (gate.active < gate.cap) {
    gate.active += 1;
    return release;
  }
  if (waitMs !== null && gate.waiters.length >= MAX_LOCK_WAITERS) throw new DomainLockBusyError("queue_full");
  await new Promise<void>((resolve, reject) => {
    const waiter: LockWaiter = { grant: resolve };
    if (waitMs !== null) {
      waiter.timer = setTimeout(() => {
        const index = gate.waiters.indexOf(waiter);
        if (index >= 0) gate.waiters.splice(index, 1);
        reject(new DomainLockBusyError("wait_timeout"));
      }, Math.max(1, waitMs));
      waiter.timer.unref();
    }
    gate.waiters.push(waiter);
  });
  return release;
}

export async function withDomainAdvisoryLocks<T>(pool: pg.Pool, domains: readonly string[], fn: () => Promise<T>, options: { waitMs?: number } = {}): Promise<T> {
  const releaseSlot = await acquireSlot(pool, options.waitMs ?? DEFAULT_LOCK_WAIT_MS);
  try {
    return await withConnectionLocks(pool, domains, fn);
  } finally {
    releaseSlot();
  }
}

/**
 * Domenelåsen for eierens kommandoer. `lockClient` er forbindelsen som holder låsen, ledig for en skriving uten egen transaksjonskontekst.
 *  - Uten `brake`: begrenset ventetid, og `assertInTime(tx)` som skriveren kaller på skrivetransaksjonen rett før den committer noe som UTVIDER. Den kjører først de utsatte triggerne (revisjonskjedens lås tas ellers først i COMMIT) og sjekker
 *    så fristen, regnet fra `calledAt` (kallets start, før en førlesning). Begge fristene gir `DomainLockBusyError("not_executed")`: ingenting er skrevet.
 *  - Med `brake` (kallet bare strammer inn): venter til den får låsen, uten frist og uten kødgrense, og lander også etter verktøyfristen. Å lande sent er trygg retning; å forkaste en brems er det ikke. Eieren får da «uavklart utfall»
 *    (verktøyfristen), aldri «ikke utført». `assertInTime()` er bare for skrivingen som under låsen viser seg å utvide likevel.
 */
export async function withOwnerCommandLocks<T>(
  pool: pg.Pool,
  domains: readonly string[],
  fn: (assertInTime: (tx: pg.PoolClient) => Promise<void>, lockClient: pg.PoolClient) => Promise<T>,
  options: { brake?: boolean; calledAt?: number } = {}
): Promise<T> {
  const brake = options.brake === true;
  const started = Date.now();
  const calledAt = options.calledAt ?? started;
  const releaseSlot = await acquireSlot(pool, brake ? null : OWNER_COMMAND_LOCK_WAIT_MS).catch((err: unknown) => {
    throw err instanceof DomainLockBusyError ? new DomainLockBusyError("not_executed") : err;
  });
  const assertInTime = async (tx: pg.PoolClient): Promise<void> => {
    await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
    if (Date.now() - calledAt > OWNER_COMMAND_COMMIT_BY_MS) throw new DomainLockBusyError("not_executed");
  };
  try {
    return await withConnectionLocks(pool, domains, (client) => fn(assertInTime, client), brake ? undefined : started + OWNER_COMMAND_LOCK_WAIT_MS);
  } finally {
    releaseSlot();
  }
}

/** Som `pool.connect()`, men gir opp ved `by`; en forbindelse som kommer for sent, går rett tilbake til poolen. */
async function connectBy(pool: pg.Pool, by: number): Promise<pg.PoolClient> {
  const pending = pool.connect();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), Math.max(1, by - Date.now())); });
  try {
    const client = await Promise.race([pending, late]);
    if (client !== undefined) return client;
  } finally {
    clearTimeout(timer);
  }
  void pending.then((c) => c.release(), () => undefined);
  throw new DomainLockBusyError("not_executed");
}

/** Tar låsene i gitt rekkefølge. Med `by`: `lock_timeout` settes til det som gjenstår, KUN for denne transaksjonen (selve sesjonslåsen overlever `COMMIT`). */
async function takeLocks(client: pg.PoolClient, domains: readonly string[], by: number | undefined): Promise<void> {
  const lock = (domain: string): Promise<unknown> => client.query("SELECT pg_advisory_lock(hashtext($1)::bigint)", [domain]);
  if (by === undefined) {
    for (const domain of domains) await lock(domain);
    return;
  }
  await client.query("BEGIN");
  try {
    for (const domain of domains) {
      await client.query("SELECT set_config('lock_timeout', $1, true)", [`${Math.max(1, by - Date.now())}ms`]);
      await lock(domain);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    if ((err as { code?: unknown }).code === "55P03") throw new DomainLockBusyError("not_executed");
    throw err;
  }
}

async function withConnectionLocks<T>(pool: pg.Pool, domains: readonly string[], fn: (client: pg.PoolClient) => Promise<T>, lockBy?: number): Promise<T> {
  const client = lockBy === undefined ? await pool.connect() : await connectBy(pool, lockBy);
  try {
    await takeLocks(client, domains, lockBy);
    return await fn(client);
  } finally {
    for (const domain of domains) {
      // D-222: tidligere `.catch(() => undefined)` - en unlock-feil (f.eks. en
      // droppet tilkobling midt i sekvensen) forsvant sporløst, OG klienten ble
      // likevel returnert til poolen med låsen fortsatt holdt av den
      // underliggende session-tilkoblingen - et fremtidig gjenbruk av SAMME
      // pooled tilkobling kunne da se en lås som aldri slippes, uten at NOEN
      // logglinje noensinne pekte mot hvorfor. Samme "isolasjon uendret, kun
      // stillheten fikset"-mønster som D-218/D-221.
      await client.query("SELECT pg_advisory_unlock(hashtext($1)::bigint)", [domain]).catch((err) => {
        console.error(JSON.stringify({
          msg: "domain_advisory_unlock_failed",
          domain,
          error: err instanceof Error ? err.message : String(err)
        }));
      });
    }
    client.release();
  }
}
