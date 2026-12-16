import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { handleRecoveryRoute, type RecoveryApiDeps, type RecoveryRouteHelpers } from "../src/recovery-routes.ts";

/**
 * WP-MC4b FIKSRUNDE 3 (delta-review A2-L3): bakgrunnsstien i recovery-rutene, uten database og uten tjener (rute-funksjonen kalles direkte med stubbede hjelpere). Permanente tester for mutantene Y12 og Y15 som overlevde fiksrunde 2.
 *  A. (Y12, Y15) en bakgrunnsoppgave som KASTER (varselet om en bekreftelse eller et avbrudd) gir fortsatt det faste 202-svaret på gulvet, ingen `unhandledRejection`, og loggen har KUN feilnavnet under den faste koden `recovery_event_notification_failed` (aldri feilteksten)
 *  B. med en injisert `background` kjøres oppgaven først når den kalles, og den avslutter alltid uten å kaste (feilen er logget som kode)
 *  C. startvarselet (`advance` etter en vellykket start) har sin egen kode `recovery_notification_failed`, og kjører uten injisert `background` også
 *  D. en kastet verdi som ikke er en `Error` logges som `non_error`
 * Hver test bruker de ekte rutene (`handleRecoveryRoute`): kun tjenesten, kroppen og loggen er stubbet.
 */
const T = "tenant-mc4b-fix3";
const REC = "rec-11111111-2222-4333-8444-555555555555";
const TOKEN = `rcf_${"a".repeat(48)}`;
const PERSON = "person-mc4b-fix3";
const SECRET_DETAIL = "intern-feil-detalj-som-aldri-skal-lekke";
const FLOOR_MS = 800;

type Service = RecoveryApiDeps["service"];
interface Run {
  handled: boolean;
  replies: Array<{ status: number; body: unknown }>;
  logs: Array<Record<string, unknown>>;
  sleeps: number[];
}

function stubService(over: Partial<Service> = {}): Service {
  return {
    request: async () => ({ ok: true, recovery_id: REC, kind: "lost_device", state: "requested" }),
    advance: async () => ({ ok: true, state: "cooling_off" }),
    cancelWithToken: async () => ({ ok: false }),
    confirmWithToken: async () => ({ ok: false }),
    deviceTrusted: async () => true,
    ...over
  } as Service;
}

/** Kaller den ekte rutefunksjonen. `sleep` er injisert (og husker ventetiden), så testen verken venter eller måler tid. */
async function call(path: string, body: unknown, service: Service, depsOver: Partial<RecoveryApiDeps> = {}): Promise<Run> {
  const run: Run = { handled: false, replies: [], logs: [], sleeps: [] };
  const deps: RecoveryApiDeps = { service, sleep: async (ms) => { run.sleeps.push(ms); }, ...depsOver };
  const helpers: RecoveryRouteHelpers = {
    res: {} as ServerResponse,
    readBody: async () => body,
    resolveGrant: async () => ({ ok: false, reason: "ubrukt" }),
    clientKey: () => "klient-nokkel-fix3",
    json: (status, payload) => { run.replies.push({ status, body: payload }); },
    requestId: () => "req-fix3",
    log: (line) => { run.logs.push(line); }
  };
  run.handled = await handleRecoveryRoute({ method: "POST", headers: {} } as IncomingMessage, new URL(`http://localhost${path}`), deps, helpers);
  return run;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** Kjører `run` og samler hver `unhandledRejection` som skjer mens den (og noen turer rundt hendelsessløyfen etterpå) pågår. */
async function withUnhandledWatch<T>(run: () => Promise<T>): Promise<{ result: T; unhandled: unknown[] }> {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", listener);
  try {
    const result = await run();
    await flush();
    return { result, unhandled };
  } finally {
    process.off("unhandledRejection", listener);
  }
}

const FIXED_ANSWER = [{ status: 202, body: { accepted: true } }];
const failureLogs = (run: Run): Array<Record<string, unknown>> => run.logs.filter((line) => typeof line["msg"] === "string" && /notification_failed$/.test(line["msg"]));

describe("A: en bakgrunnsoppgave som KASTER gir fortsatt det faste svaret, og loggen har kun feilnavnet (Y12, Y15)", () => {
  const bodyOf = { tenant_id: T, recovery_id: REC, token: TOKEN };
  const cases: Array<["confirm" | "cancel", string]> = [["confirm", "/recovery/confirm"], ["cancel", "/recovery/cancel"]];

  it.each(cases)("(Y12, Y15) %s: uten injisert `background` gir et kastende varsel 202 `{ accepted: true }` på gulvet, ingen `unhandledRejection`, og loggen har KUN `{ msg: recovery_event_notification_failed, error: <feilnavnet> }`", async (which, path) => {
    const deferring = async (input: { readonly defer?: ((task: () => Promise<unknown>) => void) | undefined }): Promise<{ ok: boolean }> => {
      input.defer?.(async () => { throw new TypeError(SECRET_DETAIL); });
      return { ok: true };
    };
    const service = stubService(which === "confirm" ? { confirmWithToken: deferring } : { cancelWithToken: deferring });
    const { result, unhandled } = await withUnhandledWatch(() => call(path, bodyOf, service));
    expect(result.handled).toBe(true);
    expect(result.replies).toEqual(FIXED_ANSWER);
    expect(result.sleeps).toHaveLength(1);
    expect(result.sleeps[0]).toBeGreaterThan(FLOOR_MS - 200);
    expect(result.sleeps[0]).toBeLessThanOrEqual(FLOOR_MS);
    expect(unhandled).toEqual([]);
    expect(failureLogs(result)).toEqual([{ msg: "recovery_event_notification_failed", error: "TypeError" }]);
    expect(JSON.stringify(result.logs)).not.toContain(SECRET_DETAIL);
  });

  it("svaret VENTER ikke på bakgrunnsoppgaven: det er avgjort mens oppgaven fortsatt står og venter, og feilen logges først etterpå", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let finished = false;
    const service = stubService({
      confirmWithToken: async (input) => {
        input.defer?.(async () => {
          await gate;
          finished = true;
          throw new RangeError(SECRET_DETAIL);
        });
        return { ok: true };
      }
    });
    const { result, unhandled } = await withUnhandledWatch(async () => {
      const run = await call("/recovery/confirm", bodyOf, service);
      expect(run.replies).toEqual(FIXED_ANSWER);
      expect(finished).toBe(false);
      expect(failureLogs(run)).toEqual([]);
      release();
      return run;
    });
    expect(finished).toBe(true);
    expect(unhandled).toEqual([]);
    expect(failureLogs(result)).toEqual([{ msg: "recovery_event_notification_failed", error: "RangeError" }]);
  });

  it("et varsel som lykkes logger ingen feil, og et avslag (`ok: false`) gir det samme faste svaret", async () => {
    const service = stubService({
      confirmWithToken: async (input) => {
        input.defer?.(async () => "levert");
        return { ok: true };
      },
      cancelWithToken: async () => ({ ok: false })
    });
    const confirmed = (await withUnhandledWatch(() => call("/recovery/confirm", bodyOf, service))).result;
    expect(confirmed.replies).toEqual(FIXED_ANSWER);
    expect(failureLogs(confirmed)).toEqual([]);
    const refused = (await withUnhandledWatch(() => call("/recovery/cancel", bodyOf, service))).result;
    expect(refused.replies).toEqual(FIXED_ANSWER);
    expect(refused.logs).toEqual([{ msg: "recovery_cancel_with_token", cancelled: false }]);
  });
});

describe("B: med en injisert `background` kjører ruten ikke oppgaven selv, og oppgaven kaster aldri", () => {
  it("(Y12) oppgaven er fanget (ikke kjørt) når svaret er sendt; når den kalles avsluttes den uten å kaste, og feilen er logget som kode", async () => {
    const captured: Array<() => Promise<unknown>> = [];
    const service = stubService({
      cancelWithToken: async (input) => {
        input.defer?.(async () => { throw new SyntaxError(SECRET_DETAIL); });
        return { ok: true };
      }
    });
    const run = await call("/recovery/cancel", { tenant_id: T, recovery_id: REC, token: TOKEN }, service, { background: (task) => { captured.push(task); } });
    expect(run.replies).toEqual(FIXED_ANSWER);
    expect(captured).toHaveLength(1);
    expect(failureLogs(run)).toEqual([]);
    await expect((captured[0] as () => Promise<unknown>)()).resolves.toBeUndefined();
    expect(failureLogs(run)).toEqual([{ msg: "recovery_event_notification_failed", error: "SyntaxError" }]);
    expect(JSON.stringify(run.logs)).not.toContain(SECRET_DETAIL);
  });
});

describe("C: startvarselet (`advance` etter en vellykket start) har sin egen kode og kjører også uten injisert `background`", () => {
  const unauthenticated = { tenant_id: T, person_id: PERSON, kind: "lost_device" };

  it("et kastende `advance` gir 202, ingen `unhandledRejection`, og loggen `{ msg: recovery_notification_failed, error: <navn> }` (ikke koden for hendelsesvarsler)", async () => {
    const service = stubService({ advance: async () => { throw new RangeError(SECRET_DETAIL); } });
    const { result, unhandled } = await withUnhandledWatch(() => call("/recovery/request", unauthenticated, service));
    expect(result.replies).toEqual(FIXED_ANSWER);
    expect(unhandled).toEqual([]);
    expect(failureLogs(result)).toEqual([{ msg: "recovery_notification_failed", error: "RangeError" }]);
    expect(JSON.stringify(result.logs)).not.toContain(SECRET_DETAIL);
  });

  it("`advance` kjøres faktisk i bakgrunnen (uten injisert `background`), med tenant og recovery-id fra den vellykkede starten, og ingenting logges som feil", async () => {
    const advanced: Array<[string, string]> = [];
    const service = stubService({ advance: async (tenantId, recoveryId) => { advanced.push([tenantId, recoveryId]); return { ok: true, state: "cooling_off" }; } });
    const { result } = await withUnhandledWatch(() => call("/recovery/request", unauthenticated, service));
    expect(result.replies).toEqual(FIXED_ANSWER);
    expect(advanced).toEqual([[T, REC]]);
    expect(failureLogs(result)).toEqual([]);
  });

  it("med en injisert `background` er `advance` ikke kjørt før oppgaven kalles", async () => {
    const captured: Array<() => Promise<unknown>> = [];
    const advanced: string[] = [];
    const service = stubService({ advance: async (_tenantId, recoveryId) => { advanced.push(recoveryId); return { ok: true, state: "cooling_off" }; } });
    const run = await call("/recovery/request", unauthenticated, service, { background: (task) => { captured.push(task); } });
    expect(run.replies).toEqual(FIXED_ANSWER);
    expect(advanced).toEqual([]);
    expect(captured).toHaveLength(1);
    await (captured[0] as () => Promise<unknown>)();
    expect(advanced).toEqual([REC]);
  });
});

describe("D: en kastet verdi som ikke er en `Error` logges som `non_error`", () => {
  it("en kastet tekst (eller et objekt) i en bakgrunnsoppgave gir `error: non_error`, aldri teksten", async () => {
    for (const thrown of [SECRET_DETAIL, { detail: SECRET_DETAIL }, 42]) {
      const service = stubService({
        confirmWithToken: async (input) => {
          input.defer?.(async () => { throw thrown; });
          return { ok: true };
        }
      });
      const { result, unhandled } = await withUnhandledWatch(() => call("/recovery/confirm", { tenant_id: T, recovery_id: REC, token: TOKEN }, service));
      expect(unhandled).toEqual([]);
      expect(failureLogs(result)).toEqual([{ msg: "recovery_event_notification_failed", error: "non_error" }]);
      expect(JSON.stringify(result.logs)).not.toContain(SECRET_DETAIL);
    }
  });
});
