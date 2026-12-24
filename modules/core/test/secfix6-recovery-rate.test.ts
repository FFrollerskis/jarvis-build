import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recoveryContactSecretKey, type RecoveryInitiationChannel } from "@jarvis/contracts";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";
import { addActiveContact, attemptCount } from "./support/wpmc4b-db.ts";
import { CONTACT_PATH, SUBJECT_CHAT, recoveryWorldFactory, type RecoveryWorld, type RecoveryWorldOptions } from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-SECFIX6 (R12): rategrunnlaget for den uautentiserte klassen av `RecoveryService.request` mot EKTE Postgres som runtime-rolle (RLS).
 * Subjektets døgnkvote og gulv-pause teller STARTEDE forsøk fra enhver kilde og alle utfall fra SAMME kilde som forsøket: et nektet forsøk fra en annen kilde
 * bruker aldri opp subjektets egen kvote og setter aldri dets pause (det telles mot den kildens egne grenser).
 *  A. nektede forsøk fra en annen kilde bruker ikke opp subjektets kvote · B. ... og forlenger ikke pausen · C. det som fortsatt teller: samme kilde (kvote og pause), startede forsøk fra alle kilder ·
 *  D. forsøk uten kjent kilde (ingen kilde-referanse lagret) regnes som SAMME ukjente kilde: de teller mot hverandre (kvote og pause) og aldri mot en navngitt kilde (sammenligningen er `IS NOT DISTINCT FROM`, ikke `=`).
 */
let db: Mc3Db;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let mk: (opts?: RecoveryWorldOptions) => Promise<RecoveryWorld>;

beforeAll(async () => {
  db = await startMc3Db("sf6rate");
  admin = db.admin;
  fx = mc3Fixtures(db, "sf6rate");
  h = mc4aHelpers(db, "sf6rate");
  mk = recoveryWorldFactory(db, fx, h, admin, db.app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const BASE = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
const DAY = 86_400_000;
/** 700 s: over gulv-pausen (600 s) og under en time, så kilde-grensen (5 per time) aldri er i spill. */
const STEP = 700_000;

/** Ett forsøk for subjektet i verdenen på det injiserte tidspunktet (lesing og skriving av teller-lageret følger samme klokke). */
const ask = (w: RecoveryWorld, atMs: number, source: string, via: RecoveryInitiationChannel = "unauthenticated_web") => {
  w.clock.ms = atMs;
  return w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via, source });
};
/** Som `ask`, men uten kilde: tjenesten lagrer da ingen kilde-referanse (`null`) for forsøket. */
const askAnon = (w: RecoveryWorld, atMs: number, via: RecoveryInitiationChannel = "unauthenticated_web") => {
  w.clock.ms = atMs;
  return w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via });
};
/** Antall lagrede tikk uten kilde-referanse for tenanten (beviser at testene faktisk går gjennom `null`-veien). */
const tickCountWithoutSource = async (w: RecoveryWorld): Promise<number> =>
  Number((await admin.query("SELECT count(*)::int AS n FROM recovery_attempts WHERE tenant_id = $1 AND source_ref IS NULL", [w.org.tenant])).rows[0]?.n ?? 0);
const codeOf = (r: { ok: boolean; code?: string }): string => (r.ok ? "ok" : (r.code ?? "ukjent"));
/** Avslutter en åpen recovery som operatør (admin), så neste forsøk ikke møter åpen-sperren. */
const closeOpen = async (w: RecoveryWorld): Promise<void> => {
  await admin.query("UPDATE recovery_requests SET state = 'cancelled', last_reason_code = 'cancelled_by_owner' WHERE tenant_id = $1 AND person_id = $2 AND state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved')", [w.org.tenant, w.cast.person]);
};

describe("A: nektede forsøk fra en annen kilde bruker ikke opp subjektets døgnkvote (3 per døgn)", () => {
  it("tre nektede forsøk fra én kilde stopper ikke subjektets eget forsøk fra en annen kilde (åpen recovery gir `already_open`)", async () => {
    const w = await mk();
    // en åpen recovery (autentisert start fra subjektets egen økt: en annen klasse, teller ikke i den uautentiserte kvoten)
    expect(codeOf(await ask(w, BASE, "sess-egen", "authenticated_session"))).toBe("ok");
    for (const i of [1, 2, 3]) expect(codeOf(await ask(w, BASE + i * STEP, "ip-fremmed")), `nektet ${i}`).toBe("already_open");
    // de nektede forsøkene er lagret og teller mot kilden (kilde-grensen), men ikke mot subjektet
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web", outcome: "already_open" })).toBe(3);
    await closeOpen(w);
    expect(codeOf(await ask(w, BASE + 4 * STEP, "ip-eier"))).toBe("ok");
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web", outcome: "started" })).toBe(1);
  }, 120_000);

  it("tre nektede forsøk (`no_contact`) fra én kilde stopper ikke et senere forsøk fra en annen kilde når kontakten er på plass", async () => {
    const w = await mk({ subjectContact: false });
    for (const i of [0, 1, 2]) expect(codeOf(await ask(w, BASE + i * STEP, "ip-fremmed")), `nektet ${i}`).toBe("no_contact");
    await addActiveContact(db, w.org.tenant, w.cast.person, "telegram", CONTACT_PATH);
    w.secrets.set(CONTACT_PATH, recoveryContactSecretKey(w.org.tenant, w.cast.person), SUBJECT_CHAT);
    expect(codeOf(await ask(w, BASE + 3 * STEP, "ip-eier"))).toBe("ok");
  }, 120_000);

  it("nektede forsøk fra mange ulike kilder teller ingen av dem mot subjektet: bare starten (1 av 3) er brukt", async () => {
    const w = await mk();
    expect(codeOf(await ask(w, BASE, "ip-a"))).toBe("ok");
    for (const [i, source] of ["ip-b", "ip-c", "ip-d", "ip-e"].entries()) expect(codeOf(await ask(w, BASE + (i + 1) * STEP, source)), source).toBe("already_open");
  }, 120_000);
});

describe("B: nektede forsøk fra en annen kilde forlenger ikke subjektets gulv-pause (600 s)", () => {
  it("et nektet forsøk 11 s før subjektets eget forsøk setter ikke pausen på nytt for en annen kilde", async () => {
    const w = await mk();
    expect(codeOf(await ask(w, BASE, "ip-a"))).toBe("ok");
    // 590 s etter starten er det pause, og det nektede forsøket er et tikk for kilde a
    expect(codeOf(await ask(w, BASE + 590_000, "ip-a"))).toBe("recovery_pause");
    await closeOpen(w);
    // 601 s etter starten (11 s etter det nektede forsøket): kilde b er ikke i pause
    expect(codeOf(await ask(w, BASE + 601_000, "ip-b"))).toBe("ok");
  }, 120_000);

  it("kontroll: samme kilde som det nektede forsøket er fortsatt i pause (kilden har sin egen pause)", async () => {
    const w = await mk();
    expect(codeOf(await ask(w, BASE, "ip-a"))).toBe("ok");
    expect(codeOf(await ask(w, BASE + 590_000, "ip-a"))).toBe("recovery_pause");
    await closeOpen(w);
    expect(codeOf(await ask(w, BASE + 601_000, "ip-a"))).toBe("recovery_pause");
  }, 120_000);
});

describe("C: det som fortsatt teller mot subjektet", () => {
  /** En start og to nektelser fra SAMME kilde (de tre per døgn). */
  const seed = async (): Promise<RecoveryWorld> => {
    const w = await mk();
    expect(codeOf(await ask(w, BASE, "ip-a"))).toBe("ok");
    expect(codeOf(await ask(w, BASE + STEP, "ip-a"))).toBe("already_open");
    expect(codeOf(await ask(w, BASE + 2 * STEP, "ip-a"))).toBe("already_open");
    return w;
  };

  it("samme kilde: en start og to nektelser bruker opp de tre per døgn, så det fjerde forsøket fra SAMME kilde nektes (kvoten per kilde er uendret)", async () => {
    const w = await seed();
    expect(codeOf(await ask(w, BASE + 3 * STEP, "ip-a"))).toBe("recovery_subject_rate_limited");
  }, 120_000);

  it("vinduet for kvoten er ekskluderende ved likhet: ett ms før døgnet er gått er den fortsatt nådd, nøyaktig ved ett døgn er den eldste falt ut", async () => {
    const edge = await seed();
    expect(codeOf(await ask(edge, BASE + DAY - 1, "ip-a"))).toBe("recovery_subject_rate_limited");
    const free = await seed();
    expect(codeOf(await ask(free, BASE + DAY, "ip-a"))).toBe("already_open");
  }, 120_000);

  it("startede forsøk teller fra enhver kilde: tre starter fra tre kilder bruker opp kvoten, og det fjerde forsøket fra en fjerde kilde nektes", async () => {
    const w = await mk();
    for (const [i, source] of ["ip-a", "ip-b", "ip-c"].entries()) {
      expect(codeOf(await ask(w, BASE + i * STEP, source)), `start ${i}`).toBe("ok");
      await closeOpen(w);
    }
    expect(codeOf(await ask(w, BASE + 3 * STEP, "ip-d"))).toBe("recovery_subject_rate_limited");
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web", outcome: "started" })).toBe(3);
  }, 120_000);

  it("en start setter pausen for alle kilder: et forsøk fra en annen kilde under 600 s etter starten nektes med pause, og ved nøyaktig 600 s er pausen over", async () => {
    const w = await mk();
    expect(codeOf(await ask(w, BASE, "ip-a"))).toBe("ok");
    expect(codeOf(await ask(w, BASE + 599_999, "ip-b"))).toBe("recovery_pause");
    await closeOpen(w);
    expect(codeOf(await ask(w, BASE + 600_000, "ip-c"))).toBe("ok");
  }, 120_000);
});

describe("D: et forsøk uten kjent kilde regnes som samme (ukjente) kilde: det teller mot andre forsøk uten kilde, og aldri mot en navngitt kilde", () => {
  it("kvote: en start og to nektelser uten kilde bruker opp de tre per døgn, så det fjerde forsøket uten kilde nektes", async () => {
    const w = await mk();
    expect(codeOf(await askAnon(w, BASE))).toBe("ok");
    expect(codeOf(await askAnon(w, BASE + STEP))).toBe("already_open");
    expect(codeOf(await askAnon(w, BASE + 2 * STEP))).toBe("already_open");
    expect(codeOf(await askAnon(w, BASE + 3 * STEP))).toBe("recovery_subject_rate_limited");
    // alle tikkene er lagret uten kilde-referanse: testen går faktisk gjennom `null`-veien (start, to nektelser og det nektede fjerde forsøket)
    expect(await tickCountWithoutSource(w)).toBe(4);
  }, 120_000);

  it("pause: et nektet forsøk uten kilde setter pausen for neste forsøk uten kilde, men ikke for et forsøk fra en navngitt kilde", async () => {
    const w = await mk();
    expect(codeOf(await ask(w, BASE, "ip-a"))).toBe("ok");
    expect(codeOf(await askAnon(w, BASE + STEP))).toBe("already_open");
    // 590 s etter forsøket uten kilde (og 1290 s etter starten): en navngitt kilde er ikke i pause, forsøket uten kilde er det
    expect(codeOf(await ask(w, BASE + STEP + 590_000, "ip-b"))).toBe("already_open");
    expect(codeOf(await askAnon(w, BASE + STEP + 590_000))).toBe("recovery_pause");
    expect(await tickCountWithoutSource(w)).toBe(2);
  }, 120_000);

  it("kvote: nektede forsøk uten kilde bruker ikke opp subjektets kvote for en navngitt kilde (bare starten er brukt)", async () => {
    const w = await mk();
    expect(codeOf(await ask(w, BASE, "ip-a"))).toBe("ok");
    expect(codeOf(await askAnon(w, BASE + STEP))).toBe("already_open");
    expect(codeOf(await askAnon(w, BASE + 2 * STEP))).toBe("already_open");
    await closeOpen(w);
    expect(codeOf(await ask(w, BASE + 3 * STEP, "ip-eier"))).toBe("ok");
    expect(await tickCountWithoutSource(w)).toBe(2);
  }, 120_000);
});
