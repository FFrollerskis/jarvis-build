import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IdentityContextSchema, ORG_SWITCH_DENIAL_CODES, POLICY_VERSION_MAX, PORT_TIMEOUT_DEFAULT_MS, PORT_TIMEOUT_MAX_MS, PortTimeoutError, TENANT_ID_PATTERN,
  clientSafeSwitchCode, evaluatePolicyVersionBinding, hasControlOrInvalidUnicode, isValidPolicyVersion, isValidTenantIdInput, loadOwnerConfig, normalizePortTimeoutMs, readPortWithTimeout, resolveIdpHealthState,
  type IdpHealthState
} from "@jarvis/contracts";

/**
 * WP-MC3 fiks-runde 1: rene egenskaper ved
 *  A. tidsgrensen på porter som leses inne i en åpen transaksjon (IdP-helse, policyversjon): en port som aldri svarer er `degraded_long`/utilgjengelig innen en kort, bundet tid; tidtakeren ryddes alltid; sene svar ignoreres uten uhåndterte avvisninger.
 *  B. taket på `policy_version` (int4-kolonnen): 1..2147483647, ellers fail closed.
 *  C. tenant-id-formen for måltenanten (kropp = ubetrodd): kontrolltegn (inkl. NUL), ugyldig Unicode og alt utenfor formen avvises.
 *  D. de faste avslagskodene i switch-revisjonen.
 */
const hang = <T>(): Promise<T> => new Promise<T>(() => undefined);
const text = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);

afterEach(() => {
  vi.useRealTimers();
});

describe("A: tidsgrense på porter", () => {
  it("standard er 250 ms: en kilde som aldri svarer er degraded_long med fail_closed rett ved fristen, ikke før", async () => {
    expect(PORT_TIMEOUT_DEFAULT_MS).toBe(250);
    vi.useFakeTimers();
    let settled: unknown;
    const run = resolveIdpHealthState({ current: () => hang<IdpHealthState>() }).then((r) => { settled = r; });
    await vi.advanceTimersByTimeAsync(249);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(settled).toEqual({ state: "degraded_long", fail_closed: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tidsgrensen kan injiseres: 20 ms gir degraded_long etter 20 ms; en rask kilde påvirkes ikke", async () => {
    vi.useFakeTimers();
    let settled: unknown;
    const run = resolveIdpHealthState({ current: () => hang<IdpHealthState>() }, 20).then((r) => { settled = r; });
    await vi.advanceTimersByTimeAsync(19);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(settled).toEqual({ state: "degraded_long", fail_closed: true });
    // en kilde som svarer innenfor fristen gir sin verdi (også en asynkron en)
    expect(await resolveIdpHealthState({ current: () => Promise.resolve<IdpHealthState>("degraded_short") }, 20)).toEqual({ state: "degraded_short", fail_closed: false });
    expect(await resolveIdpHealthState({ current: () => "healthy" }, 20)).toEqual({ state: "healthy", fail_closed: false });
  });

  it("tidtakeren ryddes i ALLE utfall (svar, kastet feil, synkron feil, ukjent verdi, tidsavbrudd)", async () => {
    vi.useFakeTimers();
    await resolveIdpHealthState({ current: () => "healthy" }, 1000);
    expect(vi.getTimerCount()).toBe(0);
    await resolveIdpHealthState({ current: () => Promise.reject(new Error("nede")) }, 1000);
    expect(vi.getTimerCount()).toBe(0);
    await resolveIdpHealthState({ current: () => { throw new Error("synkron"); } }, 1000);
    expect(vi.getTimerCount()).toBe(0);
    await resolveIdpHealthState({ current: () => "kanskje" as never }, 1000);
    expect(vi.getTimerCount()).toBe(0);
    const timedOut = resolveIdpHealthState({ current: () => hang<IdpHealthState>() }, 1000);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    await timedOut;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("et sent svar eller en sen feil etter tidsavbruddet ignoreres uten uhåndterte avvisninger", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", listener);
    try {
      let rejectLate: (err: Error) => void = () => undefined;
      const source = { current: () => new Promise<IdpHealthState>((_resolve, reject) => { rejectLate = reject; }) };
      const result = await resolveIdpHealthState(source, 15);
      expect(result).toEqual({ state: "degraded_long", fail_closed: true });
      rejectLate(new Error("sen feil"));
      await new Promise((resolve) => setTimeout(resolve, 40));
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", listener);
    }
    expect(unhandled).toEqual([]);
  });

  it("et sent GYLDIG svar etter fristen endrer ikke utfallet (fail closed er endelig)", async () => {
    let resolveLate: (state: IdpHealthState) => void = () => undefined;
    const source = { current: () => new Promise<IdpHealthState>((resolve) => { resolveLate = resolve; }) };
    const result = await resolveIdpHealthState(source, 15);
    resolveLate("healthy");
    expect(result).toEqual({ state: "degraded_long", fail_closed: true });
  });

  it("readPortWithTimeout: verdi gjennom, feil gjennom, tidsavbrudd = PortTimeoutError; synkron feil blir en avvisning", async () => {
    expect(await readPortWithTimeout(() => 7, 50)).toBe(7);
    expect(await readPortWithTimeout(async () => "x", 50)).toBe("x");
    await expect(readPortWithTimeout(() => Promise.reject(new Error("nede")), 50)).rejects.toThrow("nede");
    await expect(readPortWithTimeout(() => { throw new Error("synkron"); }, 50)).rejects.toThrow("synkron");
    const error = await readPortWithTimeout(() => hang<number>(), 10).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PortTimeoutError);
    expect((error as Error).message).toBe("port_timeout");
  });

  it("normalizePortTimeoutMs: ugyldig verdi gir standarden, og et tak hindrer at en port kan holde transaksjonen lenge", () => {
    expect(PORT_TIMEOUT_MAX_MS).toBe(5000);
    for (const bad of [undefined, null, Number.NaN, 0, -5, 0.4, Number.POSITIVE_INFINITY, "250", {}]) expect(normalizePortTimeoutMs(bad), String(bad)).toBe(PORT_TIMEOUT_DEFAULT_MS);
    expect(normalizePortTimeoutMs(1)).toBe(1);
    expect(normalizePortTimeoutMs(60)).toBe(60);
    expect(normalizePortTimeoutMs(60.9)).toBe(60);
    expect(normalizePortTimeoutMs(5000)).toBe(5000);
    expect(normalizePortTimeoutMs(5001)).toBe(5000);
    expect(normalizePortTimeoutMs(10_000_000)).toBe(5000);
  });
});

describe("B: policy_version (int4-kolonnen: 1..2147483647)", () => {
  it("taket er den største int4-verdien, og isValidPolicyVersion godtar kun trygge heltall i 1..tak", () => {
    expect(POLICY_VERSION_MAX).toBe(2147483647);
    for (const ok of [1, 2, 7, 2147483646, 2147483647]) expect(isValidPolicyVersion(ok), String(ok)).toBe(true);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, 2 ** 53, 2 ** 53 + 2, "3", null, undefined, true, [], {}]) expect(isValidPolicyVersion(bad), String(bad)).toBe(false);
  });

  it("evaluatePolicyVersionBinding nekter en bundet versjon utenfor taket selv når nåværende er lik (fail closed), og godtar kantverdiene", () => {
    expect(evaluatePolicyVersionBinding(2147483647, 2147483647)).toEqual({ ok: true });
    expect(evaluatePolicyVersionBinding(1, 1)).toEqual({ ok: true });
    const denied = { ok: false, reason: "grant_policy_version_changed" };
    expect(evaluatePolicyVersionBinding(2147483648, 2147483648)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(0, 0)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(2.5, 2.5)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(2 ** 53, 2 ** 53)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(5, 2147483647)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(2147483647, 5)).toEqual(denied);
  });

  it("IdentityContext: policy_version over taket avvises, taket selv godtas (samme tak som kolonnen); epoken har fortsatt trygt-heltall-taket", () => {
    const base = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" } as const;
    expect(IdentityContextSchema.safeParse({ ...base, policy_version: 2147483647 }).success).toBe(true);
    expect(IdentityContextSchema.safeParse({ ...base, policy_version: 2147483648 }).success).toBe(false);
    expect(IdentityContextSchema.safeParse({ ...base, membership_epoch: 2147483648 }).success).toBe(true);
    expect(IdentityContextSchema.safeParse({ ...base, membership_epoch: Number.MAX_SAFE_INTEGER }).success).toBe(true);
  });
});

describe("C: tenant-id-formen for måltenanten", () => {
  it("gyldige id-er (samme form som eier-konfigurasjonen og provisjoneringen bruker)", () => {
    for (const ok of ["tenant-a", "t-1", "ab", "a1", "tenant-mc3-org_x", "9lives", "x".repeat(64)]) {
      expect(isValidTenantIdInput(ok), ok).toBe(true);
      expect(TENANT_ID_PATTERN.test(ok), ok).toBe(true);
    }
  });

  it("ugyldige: ikke-strenger, tom, for kort, for lang, store bokstaver, mellomrom, skilletegn, bindestrek først", () => {
    for (const bad of [undefined, null, 7, {}, ["x"], true, "", "a", "x".repeat(65), "x".repeat(129), "Tenant-A", "tenant a", " tenant-a", "tenant-a ", "tenant/a", "tenant.a", "tenant:a", "-tenant", "_tenant", "tenant'; DROP", "__proto__", text(0x74, 0x65, 0x6e, 0xe9, 0x61, 0x6e, 0x74)]) {
      expect(isValidTenantIdInput(bad), String(bad)).toBe(false);
    }
  });

  it("kontrolltegn (inkl. NUL), linjeskift, DEL, C1, linje-/avsnittsskille og ugyldig Unicode (løse surrogater) avvises i alle posisjoner", () => {
    const nasty: Array<[string, string]> = [
      ["NUL", text(0)], ["SOH", text(1)], ["tabulator", text(9)], ["linjeskift", text(10)], ["vognretur", text(13)], ["ESC", text(0x1b)], ["US", text(0x1f)], ["DEL", text(0x7f)],
      ["C1 start", text(0x80)], ["NEL", text(0x85)], ["C1 slutt", text(0x9f)], ["linjeskille", text(0x2028)], ["avsnittsskille", text(0x2029)],
      ["løs høy surrogat", String.fromCharCode(0xd800)], ["løs lav surrogat", String.fromCharCode(0xdc00)], ["høy surrogat uten lav", `${String.fromCharCode(0xd83d)}x`], ["lav surrogat først", `${String.fromCharCode(0xde00)}${String.fromCharCode(0xd83d)}`]
    ];
    for (const [name, c] of nasty) {
      for (const value of [`tenant-a${c}`, `${c}tenant-a`, `tenant${c}a`, c]) {
        expect(hasControlOrInvalidUnicode(value), `${name}: ${JSON.stringify(value)}`).toBe(true);
        expect(isValidTenantIdInput(value), `${name}: ${JSON.stringify(value)}`).toBe(false);
      }
    }
  });

  it("hasControlOrInvalidUnicode godtar vanlig tekst, kombinerende tegn og gyldige surrogatpar (emoji), og de rett utenfor kontrollintervallene", () => {
    for (const fine of ["", "tenant-a", "Tenant A", "æøå", text(0x65, 0x301), `${String.fromCharCode(0xd83d)}${String.fromCharCode(0xde00)}`, text(0x20), text(0x7e), text(0xa0), text(0xa1), text(0x2027), text(0x202a)]) {
      expect(hasControlOrInvalidUnicode(fine), JSON.stringify(fine)).toBe(false);
    }
  });

  it("formen ALENE avviser allerede alle kontrolltegn- og Unicode-variantene: den eksplisitte nekten er et ekstra lag (forsvar i dybden), ikke den eneste vakten", () => {
    const nasty = [text(0), text(9), text(10), text(13), text(0x1f), text(0x7f), text(0x85), text(0x2028), String.fromCharCode(0xd800), String.fromCharCode(0xdc00)];
    for (const c of nasty) {
      for (const value of [`tenant-a${c}`, `${c}tenant-a`, `tenant${c}a`, c]) expect(TENANT_ID_PATTERN.test(value), JSON.stringify(value)).toBe(false);
    }
  });

  it("formen er den samme som eier-konfigurasjonens (drift-vakt): en streng godtas av begge eller av ingen", () => {
    const corpus = ["tenant-a", "a1", "a", "ab", "A1", "a_b", "a-b", "-ab", "_ab", "a b", "x".repeat(64), "x".repeat(65), "tenant.a", "æb", "t-1", "99"];
    for (const value of corpus) {
      const ownerAccepts = (() => {
        try {
          loadOwnerConfig({ JARVIS_TENANT_ID: value, JARVIS_OWNER_PERSON_ID: "person-a", JARVIS_OWNER_NAME: "Navn" });
          return true;
        } catch {
          return false;
        }
      })();
      expect(TENANT_ID_PATTERN.test(value), value).toBe(ownerAccepts);
    }
  });
});

describe("D: avslagskoder i switch-revisjonen", () => {
  it("policy_version_unavailable er en egen fast kode og gir klienten det samme grove svaret som øvrige årsaker", () => {
    expect(ORG_SWITCH_DENIAL_CODES).toContain("policy_version_unavailable");
    expect(new Set(ORG_SWITCH_DENIAL_CODES).size).toBe(ORG_SWITCH_DENIAL_CODES.length);
    expect(clientSafeSwitchCode("policy_version_unavailable")).toBe("switch_denied");
    expect(clientSafeSwitchCode("step_up_required")).toBe("step_up_required");
    expect(clientSafeSwitchCode("idp_degraded")).toBe("idp_degraded");
  });
});
