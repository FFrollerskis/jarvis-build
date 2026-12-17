import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCommsRuntime } from "../src/comms-wiring.ts";

/**
 * WP-SECFIX4 / hypotese F11-4: «planlagte løp utenfor ToolGateway ser ikke nødbremsen». `ReplySweep` (modules/comms) lager åpne oppfølginger direkte i forretningstjenesten (`business.createFollowup`), uten ToolGateway og uten PolicyGateway.
 * Her kjøres det EKTE planlagte tikket (`buildCommsRuntime(...).startSweeps(...)`, 30-minutters intervallet) mot en registrerende falsk pool og en spion på `createFollowup`:
 *  - bremsen AV: tikket lager oppfølgingen (positiv kontroll, uendret oppførsel),
 *  - bremsen PÅ: INGEN oppfølging og INGEN spørring mot innkommende hendelser (RØD mot koden før fiksen: den lagde oppfølgingen mens bremsen var på),
 *  - frigjøring: neste tikk tar igjen det som ble utsatt (idempotent nøkkel), ulesbar bryter og manglende bryter gir hopp (fail closed).
 */
const ENV = { JARVIS_COMMS_OUTBOUND: "on", JARVIS_COMMS_CHANNELS: "sms", JARVIS_COMMS_REPLY_SWEEP: "on" } as const;
const NOW = new Date("2026-06-01T12:00:00Z");
const OLD_MESSAGE = new Date("2026-05-30T00:00:00Z"); // eldre enn 24 timer (standard JARVIS_COMMS_REPLY_AFTER_HOURS) og innenfor vinduet

const flush = async (): Promise<void> => { for (let i = 0; i < 800; i += 1) await Promise.resolve(); };

function fakePool(): { pool: never; pendingQueries: () => number } {
  let pending = 0;
  const pool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (/FROM comms_inbound_events e/.test(sql)) {
          pending += 1;
          return { rowCount: 1, rows: [{ event_id: "evt-1", channel: "sms", account_ref: "acct-1", sender_hint: "mask", identity_id: null, received_at: OLD_MESSAGE }] };
        }
        return { rowCount: 0, rows: [] };
      },
      release: () => undefined
    })
  };
  return { pool: pool as never, pendingQueries: () => pending };
}

describe("SECFIX4 F11-4: ReplySweep under nødbremsen (ekte planlagt tikk, ikke bare enheten)", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => { logSpy.mockRestore(); vi.useRealTimers(); });

  const skipLines = (): Array<Record<string, unknown>> =>
    logSpy.mock.calls.map((c: unknown[]) => { try { return JSON.parse(String(c[0])) as Record<string, unknown>; } catch { return {}; } }).filter((l: Record<string, unknown>) => l["msg"] === "sweep_skipped_kill_switch");

  const start = (killSwitch: { isActiveDurable(): Promise<boolean> } | undefined) => {
    const created: Array<{ tenant: string; key: string | undefined }> = [];
    const business = { createFollowup: vi.fn(async (tenant: string, _space: string, input: { idempotency_key?: string }) => { created.push({ tenant, key: input.idempotency_key }); return {}; }) };
    const { pool, pendingQueries } = fakePool();
    // `killSwitch` er et NYTT, valgfritt felt (ukjent for koden før fiksen: ignoreres der, og tikket kjører som før)
    const runtime = buildCommsRuntime({ env: ENV, pool, graph: {} as never, business: business as never, secrets: { get: async () => null }, clock: () => new Date(), ...(killSwitch ? { killSwitch } : {}) } as never);
    runtime.startSweeps(["tenant-owner"], "person-owner");
    return { created, business, pendingQueries };
  };
  const tick = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(30 * 60_000); await flush(); };

  it("bremsen AV: tikket (30 min) lager oppfølgingen for den ubesvarte meldingen, med den idempotente nøkkelen (positiv kontroll: oppførselen er uendret)", async () => {
    const { created, pendingQueries } = start({ isActiveDurable: async () => false });
    await flush();
    expect(created).toEqual([]); // ikke et oppstartssveip: første tikk kommer etter 30 minutter
    await tick();
    expect(pendingQueries()).toBe(1);
    expect(created).toEqual([{ tenant: "tenant-owner", key: "reply-pending:evt-1" }]);
    expect(skipLines()).toEqual([]);
  });

  it("bremsen PÅ: tikket lager INGEN oppfølging og leser ikke engang innkommende hendelser; en logglinje navngir sveipet (RØD før fiksen)", async () => {
    const { created, pendingQueries, business } = start({ isActiveDurable: async () => true });
    await tick();
    expect(created).toEqual([]);
    expect(business.createFollowup).not.toHaveBeenCalled();
    expect(pendingQueries()).toBe(0);
    expect(skipLines()).toEqual([{ msg: "sweep_skipped_kill_switch", job: "comms-reply-sweep", reason: "kill_switch_active" }]);
  });

  it("frigjøring: det som ble utsatt under bremsen tas igjen av første tikk etter at bremsen er slått av (idempotent nøkkel, ett svar per melding)", async () => {
    let active = true;
    const { created } = start({ isActiveDurable: async () => active });
    await tick();
    expect(created).toEqual([]);
    active = false;
    await tick();
    expect(created).toEqual([{ tenant: "tenant-owner", key: "reply-pending:evt-1" }]);
    active = true;
    await tick();
    expect(created).toHaveLength(1); // PÅ igjen: ingenting nytt
  });

  it("ulesbar bryter: sveipet hoppes over (fail closed) og tikket kaster ikke; årsaken i loggen er kill_switch_unreadable", async () => {
    const { created } = start({ isActiveDurable: async () => { throw new Error("pg down"); } });
    await tick();
    expect(created).toEqual([]);
    expect(skipLines()).toEqual([{ msg: "sweep_skipped_kill_switch", job: "comms-reply-sweep", reason: "kill_switch_unreadable" }]);
  });

  it("uten bryter i oppkoblingen (feilkonfigurasjon) kjører sveipet ALDRI: manglende leser er fail closed", async () => {
    const { created } = start(undefined);
    await tick();
    expect(created).toEqual([]);
    expect(skipLines()).toEqual([{ msg: "sweep_skipped_kill_switch", job: "comms-reply-sweep", reason: "kill_switch_unreadable" }]);
  });
});
