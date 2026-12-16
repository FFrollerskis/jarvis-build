import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { recoveryContactSecretKey, type IdentityRecoveryPort, type IdentityRecoveryRequest, type IdentityRecoveryResult } from "@jarvis/contracts";
import { EnvAlertChannelConfigSource, RECOVERY_IDP_TIMEOUT_MS, RecoveryAdminService, RecoveryContactService, RecoveryNotifier } from "@jarvis/core";
import { FakeRecoverySecretReader, RecordingRecoverySignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";
import { auditOf, shiftContactTimes } from "./support/wpmc4b-db.ts";
import { clockPastExpiry, holdRecoveryRowLock, setExpiryAhead, waitFor, waitForLockWaiters } from "./support/wpmc4b-fix3.ts";
import { CONTACT_PATH, SUBJECT_CHAT, channelEnv, ownerApproval, recoveryWorldFactory, toAwaitingApproval, type RecoveryWorld, type RecoveryWorldOptions } from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b FIKSRUNDE 3 (delta-review B2): klokke, frister og levetid i fullføringen, mot EKTE Postgres. Permanente tester for mutantene som overlevde fiksrunde 2.
 *  A. (N05) KLOKKE: en fullføring eller godkjenning som VENTER på radlåsen leser godkjennerens brukbarhet på veggklokken (`clock_timestamp()`), ikke på transaksjonens start (`now()`)
 *  B. (N21, N22) IdP-fristen: standardfristen BRUKES (ikke bare konstanten), og tidtakeren ryddes med SAMME håndtak
 *  C. (Y37) levetiden går ut MIDT i en transaksjon: databasetriggeren leser veggklokken (godkjenning, fullføring og kjerneløpet «utløper mens IdP-kallet pågår»)
 *  D. (N30) en kontakt fjernet for 23 t 59 min siden opptar fortsatt plassen (tjenesten og databasetriggeren); 24 t 1 min etter er den fri
 *  E. (B2-C1 «orphan», B2-C3) DOKUMENTERTE BEGRENSNINGER ved en hengende IdP (`BLOCKED_EXTERNAL`): en sen suksess etter avbrutt recovery avstemmes ikke, og en samtidig andre fullføring gir to overlappende IdP-kall; pinnet som DAGENS atferd (runbook 12)
 * Ingen test venter en gjettet tid: de venter på det databasen viser (kø på en lås, databasens klokke forbi `expires_at`).
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let world: (opts?: RecoveryWorldOptions) => Promise<RecoveryWorld>;

beforeAll(async () => {
  db = await startMc3Db("mc4bfx3c");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bfx3c");
  h = mc4aHelpers(db, "mc4bfx3c");
  world = recoveryWorldFactory(db, fx, h, admin, app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const stateOf = async (tenant: string, id: string): Promise<string> => (await admin.query("SELECT state FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0].state as string;
const tickets = async (tenant: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [tenant])).rows[0].n as number;
const errorOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return "OK";
  } catch (err) {
    return String((err as { message?: string }).message ?? err);
  }
};
const memberUpdate = (tenant: string, person: string, set: string): Promise<unknown> => admin.query(`UPDATE person_tenants SET ${set} WHERE tenant_id = $1 AND person_id = $2`, [tenant, person]);

/** En recovery i `approved` (eierens signerte godkjenning er registrert) i en ny verden. */
async function approvedWorld(kind: "lost_device" | "new_passkey" | "account_recovery" = "lost_device"): Promise<{ w: RecoveryWorld; id: string }> {
  const w = await world();
  const id = await toAwaitingApproval(db, w, kind);
  const rec = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id, { kind }) });
  if (!rec.ok || rec.state !== "approved") throw new Error(`forventet approved: ${JSON.stringify(rec)}`);
  return { w, id };
}

describe("A: KLOKKE (N05): godkjennerens brukbarhet leses på veggklokken når en fullføring eller godkjenning har VENTET på radlåsen", () => {
  /**
   * `start()` kjøres mens en annen transaksjon holder radlåsen; den STÅR I KØ (observert i databasen). `during()` kjøres mens den venter (aldri før køen er sett), så slippes låsen. Transaksjonens `now()` er da FØR `during()`, og `clock_timestamp()` ETTER.
   */
  async function whileQueued<T>(w: RecoveryWorld, id: string, start: () => Promise<T>, during: () => Promise<unknown>): Promise<T> {
    const lock = await holdRecoveryRowLock(db, w.org.tenant, id);
    try {
      const running = start();
      await waitForLockWaiters(db, 1);
      await during();
      await lock.release();
      return await running;
    } finally {
      await lock.release();
    }
  }

  it("(N05, valid_to) eierens medlemskap UTLØPER mens `complete()` står i kø på radlåsen: `approver_role_lost`, ingen billett, raden står `approved` (på `now()` ville godkjenneren fortsatt vært brukbar)", async () => {
    const { w, id } = await approvedWorld();
    const out = await whileQueued(w, id, () => w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" }), () => memberUpdate(w.org.tenant, w.owner.person, "valid_to = clock_timestamp()"));
    expect(out).toEqual({ ok: false, code: "approver_role_lost" });
    expect(await tickets(w.org.tenant)).toBe(0);
    expect(await stateOf(w.org.tenant, id)).toBe("approved");
  });

  it("(N05, valid_from) eierens medlemskap BLIR STARTET mens `complete()` står i kø på radlåsen: fullføringen går (billetten er utstedt); på `now()` ville godkjenneren fortsatt vært «ikke startet»", async () => {
    const { w, id } = await approvedWorld();
    await memberUpdate(w.org.tenant, w.owner.person, "valid_from = now() + interval '1 hour'");
    const out = await whileQueued(w, id, () => w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" }), () => memberUpdate(w.org.tenant, w.owner.person, "valid_from = clock_timestamp()"));
    expect(out).toMatchObject({ ok: true, action: "issue_enrollment_ticket" });
    expect(await tickets(w.org.tenant)).toBe(1);
    expect(await stateOf(w.org.tenant, id)).toBe("completed");
  });

  it("(N05, godkjenning) det samme når `recordApproval` står i kø: eierens medlemskap utløper mens godkjenningen venter på radlåsen: `approver_role_invalid`, ingen godkjenningsrad, raden står `awaiting_approval`", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w, "lost_device");
    const out = await whileQueued(w, id, () => w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) }), () => memberUpdate(w.org.tenant, w.owner.person, "valid_to = clock_timestamp()"));
    expect(out).toEqual({ ok: false, code: "approver_role_invalid" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rows[0].n).toBe(0);
    expect(await stateOf(w.org.tenant, id)).toBe("awaiting_approval");
  });
});

describe("B: IdP-fristen (N21, N22): standardfristen BRUKES og tidtakeren ryddes med SAMME håndtak", () => {
  interface TimerCall {
    delay: unknown;
    handle: unknown;
    stack: string;
  }

  /** Husker `setTimeout`-/`clearTimeout`-kallene mens `run` kjøres (alle kalles gjennom til de ekte). `stack` viser hvem som armerte tidtakeren: pg-pool og andre bruker tidtakere også. */
  async function withTimerSpy<T>(run: () => Promise<T>): Promise<{ result: T; armed: TimerCall[]; cleared: unknown[] }> {
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const armed: TimerCall[] = [];
    const cleared: unknown[] = [];
    const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, delay?: number, ...rest: unknown[]) => {
      const handle = (realSet as (...a: unknown[]) => unknown)(handler, delay, ...rest);
      armed.push({ delay, handle, stack: new Error("spy").stack ?? "" });
      return handle;
    }) as never);
    const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: unknown) => {
      cleared.push(handle);
      return (realClear as (...a: unknown[]) => unknown)(handle);
    }) as never);
    try {
      const result = await run();
      return { result, armed, cleared };
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  }
  const idpTimersOf = (armed: TimerCall[]): TimerCall[] => armed.filter((t) => t.stack.includes("resetPasskeyWithin"));
  const instantIdp: IdentityRecoveryPort = { resetPasskey: async () => ({ ok: true }) };

  it("(N21) uten `idpTimeoutMs` armerer IdP-kallet tidtakeren med NØYAKTIG standardfristen (10 s), ikke bare en konstant som ligger ubrukt", async () => {
    expect(RECOVERY_IDP_TIMEOUT_MS).toBe(10_000);
    const { w, id } = await approvedWorld("new_passkey");
    const service = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: instantIdp, signals: w.adminSink });
    const spied = await withTimerSpy(() => service.complete({ tenant_id: w.org.tenant, recovery_id: id }));
    expect(spied.result).toMatchObject({ ok: true, action: "reset_passkey" });
    const mine = idpTimersOf(spied.armed);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.delay).toBe(RECOVERY_IDP_TIMEOUT_MS);
  });

  it("(N21) en oppgitt `idpTimeoutMs` gjelder i stedet for standarden (og avrundes ned til hele millisekunder)", async () => {
    const { w, id } = await approvedWorld("new_passkey");
    const service = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: instantIdp, signals: w.adminSink, idpTimeoutMs: 1234.9 });
    const spied = await withTimerSpy(() => service.complete({ tenant_id: w.org.tenant, recovery_id: id }));
    expect(spied.result).toMatchObject({ ok: true });
    expect(idpTimersOf(spied.armed).map((t) => t.delay)).toEqual([1234]);
  });

  it("(N22) tidtakeren RYDDES: `clearTimeout` kalles med SAMME håndtak som `setTimeout` ga, både når IdP-en svarer ok og når den kaster (ellers står en 10 s tidtaker igjen per fullføring)", async () => {
    for (const identity of [instantIdp, { resetPasskey: () => Promise.reject(new Error("idp-detalj")) } as IdentityRecoveryPort]) {
      const { w, id } = await approvedWorld("new_passkey");
      const service = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity, signals: w.adminSink });
      const spied = await withTimerSpy(() => service.complete({ tenant_id: w.org.tenant, recovery_id: id }));
      const mine = idpTimersOf(spied.armed);
      expect(mine).toHaveLength(1);
      expect(spied.cleared.some((c) => c === mine[0]?.handle), JSON.stringify(spied.result)).toBe(true);
    }
  });
});

describe("C: levetiden går ut MIDT i en transaksjon (Y37): databasetriggeren leser veggklokken (`clock_timestamp()`), ikke transaksjonens start (`now()`)", () => {
  /**
   * En åpen admin-transaksjon som STARTER før utløpet: levetiden settes til 800 ms frem i tid ETTER at transaksjonen har begynt (så `now()` er garantert før `expires_at`), og testen venter til databasens veggklokke har passert den.
   * Kontroll: `now()` er fortsatt før utløpet mens `clock_timestamp()` er etter (ellers beviser testen ingenting).
   */
  async function afterExpiryInsideTransaction(w: RecoveryWorld, id: string, prepare: (client: pg.PoolClient) => Promise<void>, statement: string): Promise<string> {
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await setExpiryAhead(db, w.org.tenant, id, 800);
      await prepare(client);
      await waitFor("levetiden er passert på veggklokken", () => clockPastExpiry(db, w.org.tenant, id));
      const clocks = (await client.query("SELECT now() < expires_at AS tx_start_before_expiry, clock_timestamp() >= expires_at AS wall_clock_after_expiry FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, id])).rows[0];
      expect(clocks).toEqual({ tx_start_before_expiry: true, wall_clock_after_expiry: true });
      return await errorOf(() => client.query(statement, [w.org.tenant, id]));
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  it("(Y37 a) `awaiting_approval -> approved` nektes når levetiden utløper midt i transaksjonen (selv med en gyldig operatørgodkjenning i samme transaksjon); raden står uendret", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w, "lost_device");
    const error = await afterExpiryInsideTransaction(
      w, id,
      async (client) => {
        await client.query(
          "INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, approver_key_fingerprint, approving_device_id, decision, evidence_digest) VALUES ($1, $2, $3, 'operator', 'system:operator_cli', NULL, NULL, 'approve', NULL)",
          [w.org.tenant, id, `apr-${randomUUID()}`]
        );
      },
      "UPDATE recovery_requests SET state = 'approved' WHERE tenant_id = $1 AND recovery_id = $2"
    );
    expect(error).toContain("recovery_expired_cannot_advance");
    expect(await stateOf(w.org.tenant, id)).toBe("awaiting_approval");
  });

  it("(Y37 b) `approved -> completed` nektes når levetiden utløper midt i transaksjonen; raden står `approved`", async () => {
    const { w, id } = await approvedWorld();
    const error = await afterExpiryInsideTransaction(w, id, async () => undefined, "UPDATE recovery_requests SET state = 'completed', completion_action = 'issue_enrollment_ticket', completion_result = 'ok' WHERE tenant_id = $1 AND recovery_id = $2");
    expect(error).toContain("recovery_expired_cannot_advance");
    expect(await stateOf(w.org.tenant, id)).toBe("approved");
  });

  /** En IdP som er et eksternt kall som tar tid: den svarer `ok` først når DATABASENS veggklokke har passert levetiden (en ren lesing blokkerer aldri på radlåsen fullføringen holder). */
  class ExpiryWaitingIdp implements IdentityRecoveryPort {
    calls = 0;
    constructor(private readonly tenant: string, private readonly recoveryId: string) {}
    async resetPasskey(_request: IdentityRecoveryRequest): Promise<IdentityRecoveryResult> {
      this.calls += 1;
      await waitFor("levetiden går ut under IdP-kallet", () => clockPastExpiry(db, this.tenant, this.recoveryId), 30_000, 25);
      return { ok: true };
    }
  }

  /** Én fullføring der levetiden går ut under IdP-kallet. `lifetimeMs` er så romslig at forarbeidet (noen få setninger) aldri når å se levetiden som passert; `expired` betyr at maskinen var for treg (da prøves en lengre levetid). */
  async function expiresDuringIdp(kind: "new_passkey" | "account_recovery"): Promise<{ w: RecoveryWorld; id: string; idp: ExpiryWaitingIdp; out: unknown }> {
    for (const lifetimeMs of [4_000, 12_000, 30_000]) {
      const { w, id } = await approvedWorld(kind);
      const idp = new ExpiryWaitingIdp(w.org.tenant, id);
      const service = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: idp, signals: w.adminSink });
      await setExpiryAhead(db, w.org.tenant, id, lifetimeMs);
      const out = await service.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" });
      if ((out as { code?: string }).code !== "expired") return { w, id, idp, out };
    }
    throw new Error("forarbeidet i fullføringen brukte hele levetiden, selv på 30 s");
  }

  it("(Y37 c) KJERNELØPET: levetiden utløper MENS IdP-kallet pågår (`new_passkey` og `account_recovery`): IdP-en ble kalt (tilbakestillingen er gjort), men fullføringen avvises KODET av databasen (`rejected_by_database`, ikke et kast), ingen billett, ingen fullført-revisjon, raden står `approved`", async () => {
    const runs = await Promise.all([expiresDuringIdp("new_passkey"), expiresDuringIdp("account_recovery")]);
    for (const { w, id, idp, out } of runs) {
      expect(out).toEqual({ ok: false, code: "rejected_by_database" });
      expect(idp.calls).toBe(1);
      expect(await tickets(w.org.tenant)).toBe(0);
      expect(await stateOf(w.org.tenant, id)).toBe("approved");
      expect(await auditOf(db, w.org.tenant, "recovery.completed")).toEqual([]);
    }
  }, 120_000);

  it("kontroll: samme løp med en levetid som IKKE utløper under IdP-kallet fullføres som før (billetten og tilbakestillingen er gjort, raden er `completed`)", async () => {
    const { w, id } = await approvedWorld("account_recovery");
    let calls = 0;
    const service = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: { resetPasskey: async () => { calls += 1; return { ok: true }; } }, signals: w.adminSink });
    expect(await service.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toMatchObject({ ok: true, action: "issue_ticket_and_reset_passkey" });
    expect(calls).toBe(1);
    expect(await tickets(w.org.tenant)).toBe(1);
    expect(await stateOf(w.org.tenant, id)).toBe("completed");
  });
});

describe("D: en kontakt fjernet for 23 t 59 min siden opptar fortsatt plassen (N30)", () => {
  const NEW_CHAT = "971000222";
  const WITHIN_24H_S = 24 * 3600 - 60;
  const BEYOND_24H_S = 24 * 3600 + 60;

  /** Kontakttjenesten mot SAMME verden (subjektets aktive kontakt ligger under plass 0; plass 1 har en annen adresse). */
  async function scene(): Promise<{ w: RecoveryWorld; service: RecoveryContactService; oldContact: string; register: (slot: number) => ReturnType<RecoveryContactService["register"]> }> {
    const w = await world();
    const key = (slot: number): string => recoveryContactSecretKey(w.org.tenant, w.cast.person, slot);
    w.secrets.set(CONTACT_PATH, key(1), NEW_CHAT);
    const channel = new EnvAlertChannelConfigSource(channelEnv());
    const service = new RecoveryContactService({ pool: app, notifier: new RecoveryNotifier({ channel, transports: { telegram: w.transport } }), secrets: w.secrets as FakeRecoverySecretReader, channel, signals: new RecordingRecoverySignalSink() });
    const oldContact = (await admin.query("SELECT contact_id FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active'", [w.org.tenant, w.cast.person])).rows[0].contact_id as string;
    const register = (slot: number) => service.register({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "telegram", secret_path: CONTACT_PATH, secret_key: key(slot), actor_ref: `person:${w.cast.person}` });
    return { w, service, oldContact, register };
  }

  it("tjenesten: fjernet for 23 t 59 min siden er plassen forgjengerens (samme plass `same_slot`, en annen plass er et bytte som varsler den fjernede kontaktens adresse); fjernet for 24 t 1 min siden er plassen fri (`pending_test`)", async () => {
    const within = await scene();
    expect(await within.service.remove(within.w.org.tenant, within.oldContact)).toEqual({ ok: true });
    await shiftContactTimes(db, within.w.org.tenant, within.oldContact, { removedSecondsAgo: WITHIN_24H_S });
    within.w.transport.sent.length = 0;
    expect(await within.register(0)).toEqual({ ok: false, code: "same_slot" });
    expect(within.w.transport.sent).toEqual([]);
    expect(await within.register(1)).toMatchObject({ ok: true, state: "pending_change" });
    expect(within.w.transport.textsTo(SUBJECT_CHAT)).toHaveLength(1);
    expect(within.w.transport.textsTo(NEW_CHAT)).toEqual([]);

    const beyond = await scene();
    expect(await beyond.service.remove(beyond.w.org.tenant, beyond.oldContact)).toEqual({ ok: true });
    await shiftContactTimes(db, beyond.w.org.tenant, beyond.oldContact, { removedSecondsAgo: BEYOND_24H_S });
    expect(await beyond.register(0)).toMatchObject({ ok: true, state: "pending_test" });
  });

  it("databasetriggeren: en ny kontakt uten bytte-løp nektes (`recovery_contact_recent_removal`) mens den forrige aktive ble fjernet for 23 t 59 min siden, og godtas 24 t 1 min etter", async () => {
    const { w, oldContact } = await scene();
    await admin.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2", [w.org.tenant, oldContact]);
    const insert = (slot: number): Promise<unknown> => admin.query(
      "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'system:test')",
      [w.org.tenant, `rcn-${randomUUID()}`, w.cast.person, CONTACT_PATH, recoveryContactSecretKey(w.org.tenant, w.cast.person, slot)]
    );
    await shiftContactTimes(db, w.org.tenant, oldContact, { removedSecondsAgo: WITHIN_24H_S });
    expect(await errorOf(() => insert(1))).toContain("recovery_contact_recent_removal");
    await shiftContactTimes(db, w.org.tenant, oldContact, { removedSecondsAgo: BEYOND_24H_S });
    expect(await errorOf(() => insert(1))).toBe("OK");
  });
});

describe("E: DOKUMENTERTE BEGRENSNINGER ved en hengende IdP (`BLOCKED_EXTERNAL`, runbook 12): pinnet som DAGENS atferd, ikke som ønsket atferd (B2-C1 «orphan», B2-C3)", () => {
  /**
   * Disse to testene pinner det runbooken (12) kaller IdP-adapterens HARDE forutsetninger. De beskriver en kjent og dokumentert begrensning, IKKE en anbefaling: ingen ekte IdP-adapter er koblet, og porten har ingen frist eller avbrudd (kallet avbrytes ikke, fristen er bare en tidtaker rundt det).
   * Når IdP-WP-en lander (idempotens per `recovery_id`, `deadline_ms`/`AbortSignal` i porten, revisjonsrad og `idp_attempted`-markør, avstemming av en sen suksess), skal testene endres BEVISST sammen med runbooken; en grønn test her er ikke en godkjenning av atferden.
   * Ingen test venter en gjettet tid: IdP-en holdes av en port som testen åpner selv, og testene venter på det IdP-en og databasen faktisk viser.
   */
  const IDP_DEADLINE_MS = 400;

  /** En ekstern IdP som holdes tilbake til `open()`; den husker hvert kall, hvor mange som er i flukt samtidig og hvor mange som til slutt lyktes (kallene avbrytes aldri). */
  class GatedIdp implements IdentityRecoveryPort {
    readonly requests: IdentityRecoveryRequest[] = [];
    inFlight = 0;
    maxInFlight = 0;
    completed = 0;
    private release: () => void = () => undefined;
    private readonly gate = new Promise<void>((resolve) => {
      this.release = resolve;
    });
    open(): void {
      this.release();
    }
    async resetPasskey(request: IdentityRecoveryRequest): Promise<IdentityRecoveryResult> {
      this.requests.push(request);
      this.inFlight += 1;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      try {
        await this.gate;
        this.completed += 1;
        return { ok: true };
      } finally {
        this.inFlight -= 1;
      }
    }
  }

  async function hangingScene(): Promise<{ w: RecoveryWorld; id: string; idp: GatedIdp; service: RecoveryAdminService }> {
    const { w, id } = await approvedWorld("new_passkey");
    const idp = new GatedIdp();
    const service = new RecoveryAdminService({ adminPool: admin, runtime: w.service, identity: idp, signals: w.adminSink, idpTimeoutMs: IDP_DEADLINE_MS });
    return { w, id, idp, service };
  }

  it("(B2-C1 «orphan») en SEN IdP-suksess etter at eieren har avbrutt: databasen sier `cancelled` (ingen billett, ingen `recovery.completed`), men IdP-en HAR utført tilbakestillingen, og ingenting i Jarvis avstemmer det (ingen `recovery.blocked`-rad, ingen markør)", async () => {
    const { w, id, idp, service } = await hangingScene();
    const completing = service.complete({ tenant_id: w.org.tenant, recovery_id: id });
    await waitFor("IdP-kallet er startet", async () => idp.requests.length === 1);
    // eieren avbryter mens IdP-kallet henger: avbruddet venter på radlåsen til fristen slipper den
    const cancelling = w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: id });
    expect(await completing).toEqual({ ok: false, code: "idp_unavailable" });
    expect(await cancelling).toEqual({ ok: true });
    expect(await stateOf(w.org.tenant, id)).toBe("cancelled");
    expect(idp.completed).toBe(0);
    // IdP-en svarer SENT med suksess: tilbakestillingen er gjort hos leverandøren
    idp.open();
    await waitFor("det sene IdP-svaret", async () => idp.completed === 1);
    // ... og Jarvis vet det ikke: raden er fortsatt `cancelled`, og det finnes ingen revisjonsrad som sier at IdP-en ble forsøkt
    expect(await stateOf(w.org.tenant, id)).toBe("cancelled");
    expect(await tickets(w.org.tenant)).toBe(0);
    expect(await auditOf(db, w.org.tenant, "recovery.cancelled")).toHaveLength(1);
    expect(await auditOf(db, w.org.tenant, "recovery.completed")).toEqual([]);
    expect(await auditOf(db, w.org.tenant, "recovery.blocked")).toEqual([]);
    expect(idp.requests).toEqual([{ tenant_id: w.org.tenant, person_id: w.cast.person, recovery_id: id }]);
  });

  it("(B2-C3) fristen slipper låsene: en SAMTIDIG andre `complete()` slipper inn mens det første IdP-kallet fortsatt henger (kallet avbrytes ikke), så IdP-en har TO kall i flukt for SAMME `recovery_id`; raden står `approved` og ingen billett er utstedt", async () => {
    const { w, id, idp, service } = await hangingScene();
    const first = service.complete({ tenant_id: w.org.tenant, recovery_id: id });
    await waitFor("det første IdP-kallet", async () => idp.requests.length === 1);
    const second = service.complete({ tenant_id: w.org.tenant, recovery_id: id });
    expect(await first).toEqual({ ok: false, code: "idp_unavailable" });
    await waitFor("det andre IdP-kallet", async () => idp.requests.length === 2);
    // det første kallet henger fortsatt: begge er i flukt samtidig, for samme recovery
    expect(idp.inFlight).toBe(2);
    expect(idp.requests.map((r) => r.recovery_id)).toEqual([id, id]);
    expect(await second).toEqual({ ok: false, code: "idp_unavailable" });
    expect(idp.maxInFlight).toBe(2);
    expect(await stateOf(w.org.tenant, id)).toBe("approved");
    expect(await tickets(w.org.tenant)).toBe(0);
    // begge lykkes SENT hos IdP-en: to utførte tilbakestillinger for ÉN recovery som fortsatt står `approved` (idempotens per `recovery_id` er derfor en HARD forutsetning)
    idp.open();
    await waitFor("begge sene IdP-svar", async () => idp.completed === 2);
    expect(await stateOf(w.org.tenant, id)).toBe("approved");
  });
});
