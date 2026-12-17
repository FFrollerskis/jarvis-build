import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brakeExpandingAction, registerBrakeRoute, routeBrake, type BrakeReader } from "../src/kill-switch-brake.ts";

/**
 * WP-SECFIX4, runde 5 (lead-fix-review LOW-2): ATFERDSTEST for de to loggstedene som ble redigert med `redactForLog` (`kill-switch-brake.ts` revisjonsfeil og `main.ts` oppstartskicket). Den statiske RAW/REDACTED-klassifiseringen i
 * `mc8b-log-sinks.test.ts` ser at et kall finnes, men ikke argumentene; denne filen låser at (1) hemmeligheter i en feiltekst aldri når loggen, (2) taket (80 tegn) gjelder, (3) redigeringen skjer FØR kuttet, (4) en kastet verdi som
 * ikke er en `Error` ikke gjengis i det hele tatt, og (5) kallstedet i `main.ts` fortsatt går via `redactForLog(err, 200)`. Syntetiske hemmeligheter bygges ved kjøring (ingen ekte nøkkelform i kildeteksten).
 */
const BEARER = ["Bear", "er ", "abcdefghijklmnopqrstuvwxyz012345"].join("");
const GITHUB_TOKEN = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const IDENTITY = { tenant_id: "t-1", person_id: "p-1", session_id: "s-1", device_id: "d-1" } as unknown as IdentityContext;
const BRAKE_ON: BrakeReader = { isActiveDurable: async () => true };
const fakeRes = (): ServerResponse => ({ getHeader: (name: string) => (name === "x-request-id" ? "req-log" : undefined) }) as unknown as ServerResponse;

/** En pool der `connect()` kaster den gitte verdien (en tilkoblingsfeil; verdien trenger ikke være en `Error`). */
const connectThrows = (thrown: unknown): pg.Pool => ({ connect: async () => { throw thrown; } }) as unknown as pg.Pool;
/** En pool som kobler til, men der selve revisjonsinnsettingen feiler med en databasefeil (BEGIN/set_config/ROLLBACK går som vanlig). */
const insertThrows = (err: Error): pg.Pool => ({
  connect: async () => ({
    query: async (sql: string) => {
      if (/INSERT INTO audit_events/.test(sql)) throw err;
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined
  })
}) as unknown as pg.Pool;

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
});
/** Alle `console.error`-kall som tekstlinjer (hver skal være ÉN JSON-linje). */
const errorLines = (): string[] => errSpy.mock.calls.map((call: unknown[]) => String(call[0]));
const parsedAuditFailures = (): Array<Record<string, unknown>> => errorLines().map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry["msg"] === "effect_route_audit_write_failed");

/** Rutekroken for en effekt-rute med bremsen PÅ og den gitte poolen (identiteten finnes, så revisjonen forsøkes). */
const refuseViaRoute = async (pool: pg.Pool) => {
  const res = fakeRes();
  registerBrakeRoute(res, "POST", "/vision/capture/request");
  return routeBrake({ killSwitch: BRAKE_ON, pool }, res, IDENTITY);
};
/** Håndterer-bremsen for en handling på en multipleksert config-rute (egen inngang til samme revisjonsskriving). */
const refuseViaAction = async (pool: pg.Pool) => {
  const res = fakeRes();
  registerBrakeRoute(res, "POST", "/owner/identity-links");
  return brakeExpandingAction({ killSwitch: BRAKE_ON, pool }, res, IDENTITY, "link");
};
const REFUSED = { status: 503, body: { error: "effect_blocked", reason: "kill_switch_active", request_id: "req-log" } };

describe("SECFIX4 revisjonsfeil-loggen (kill-switch-brake.ts): hemmeligheter, tak og kastet verdi", () => {
  const longSecretError = (): Error => new Error(`pg: connection refused ${BEARER} then ${GITHUB_TOKEN} ${"x".repeat(300)}`);

  for (const [navn, refuse] of [["rutekroken", refuseViaRoute], ["håndterer-bremsen", refuseViaAction]] as const) {
    it(`${navn}: en tilkoblingsfeil med hemmeligheter logges som ÉN linje med fast form, redigert og kuttet til nøyaktig 80 tegn; avslaget er uendret`, async () => {
      expect(await refuse(connectThrows(longSecretError()))).toEqual(REFUSED);
      expect(errorLines()).toHaveLength(1);
      const [line] = errorLines();
      expect(line).not.toContain(BEARER);
      expect(line).not.toContain(GITHUB_TOKEN);
      expect(line).not.toContain("abcdefghijklmnop");
      expect(line).not.toContain("A1b2C3d4");
      const entry = JSON.parse(line as string) as Record<string, unknown>;
      expect(Object.keys(entry).sort()).toEqual(["error", "msg", "reason"]);
      expect(entry["msg"]).toBe("effect_route_audit_write_failed");
      expect(entry["reason"]).toBe("kill_switch_active");
      const text = entry["error"] as string;
      expect(text.startsWith("Error: pg: connection refused ")).toBe(true); // feilen selv er med (ikke en konstant), men redigert
      expect(text).toContain("[REDACTED:bearer_token]");
      expect(text).toHaveLength(80); // taket er nøyaktig 80 (teksten er lengre enn det før kuttet)
    });
  }

  it("redigeringen skjer FØR kuttet: et token som krysser kappegrensen etterlater ingen rest av seg selv", async () => {
    const err = new Error(`${"x".repeat(60)} ${GITHUB_TOKEN}`); // «Error: » + 60 + mellomrom = 68 tegn; tokenet starter på 68 og ville ligget delvis innenfor 80 tegn ved kutt-først
    await refuseViaRoute(connectThrows(err));
    const [entry] = parsedAuditFailures();
    const text = entry?.["error"] as string;
    expect(text).toBeDefined();
    expect(text).not.toContain("gh" + "p_");
    expect(text).not.toContain("A1b2C3d4");
    expect(text).toContain("[REDACTED:"); // tokenet er erstattet av en markør (som selv kan være kuttet av taket)
    expect(text.length).toBeLessThanOrEqual(80);
  });

  it("en databasefeil midt i revisjonsskrivingen (etter at forbindelsen er tatt) redigeres på samme måte, og avslaget er uendret", async () => {
    const err = new Error(`duplicate key (note=${BEARER}) ${GITHUB_TOKEN}`);
    expect(await refuseViaRoute(insertThrows(err))).toEqual(REFUSED);
    const [entry] = parsedAuditFailures();
    expect(entry?.["error"]).toBeDefined();
    expect(errorLines().join("\n")).not.toContain("abcdefghijklmnop");
    expect(errorLines().join("\n")).not.toContain("A1b2C3d4");
  });

  for (const [beskrivelse, thrown] of [
    ["en streng med en hemmelighet", `connection reset ${BEARER}`],
    ["et objekt med en hemmelighet", { detail: `${BEARER} ${GITHUB_TOKEN}` }],
    ["undefined", undefined],
    ["null", null],
    ["et tall", 42]
  ] as const) {
    it(`en kastet verdi som IKKE er en Error (${beskrivelse}) gjengis aldri: feltet er konstanten «unknown»`, async () => {
      expect(await refuseViaRoute(connectThrows(thrown))).toEqual(REFUSED);
      expect(errorLines()).toHaveLength(1);
      const [entry] = parsedAuditFailures();
      expect(entry).toEqual({ msg: "effect_route_audit_write_failed", reason: "kill_switch_active", error: "unknown" });
      expect(errorLines().join("\n")).not.toContain("abcdefghijklmnop");
      expect(errorLines().join("\n")).not.toContain("A1b2C3d4");
    });
  }

  it("ingen logglinje når revisjonen lykkes, og ingen når det ikke finnes pool eller identitet (loggen er KUN for en revisjonsfeil)", async () => {
    const ok = { connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined }) } as unknown as pg.Pool;
    expect(await refuseViaRoute(ok)).toEqual(REFUSED);
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/vision/capture/request");
    expect(await routeBrake({ killSwitch: BRAKE_ON }, res, IDENTITY)).toEqual(REFUSED); // ingen pool
    const res2 = fakeRes();
    registerBrakeRoute(res2, "POST", "/vision/capture/request");
    expect(await routeBrake({ killSwitch: BRAKE_ON, pool: connectThrows(longSecretError()) }, res2, undefined)).toEqual(REFUSED); // ingen identitet
    expect(errorLines()).toEqual([]);
  });
});

describe("SECFIX4 oppstartskicket i main.ts: kallstedet går via redactForLog (kildelås)", () => {
  const MAIN = readFileSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)), "utf8");
  const lines = MAIN.split("\n").filter((line) => line.includes("memory_reembed_boot_kick_brake_failed"));

  it("det finnes nøyaktig ÉN loggline for bremsefeilen i oppstartskicket, og den bruker redactForLog(err, 200) uten råtekst-former", () => {
    expect(lines).toHaveLength(1);
    const [line] = lines as [string];
    expect(line).toContain("console.error(");
    expect(line).toContain("error: redactForLog(err, 200)");
    expect(line).not.toMatch(/\.message|String\(err\)|\.slice\(|\$\{/);
  });

  it("redactForLog er importert fra @jarvis/core i main.ts (ikke en lokal erstatning)", () => {
    expect(MAIN).toMatch(/import\s*\{[^}]*\bredactForLog\b[^}]*\}\s*from\s*"@jarvis\/core"/);
  });

  it("kallstedet er den YTRE catch-grenen til underBrake(…, \"memory-reembed-boot-kick\", …) (rett kall, ikke en tilfeldig linje)", () => {
    const start = MAIN.indexOf('underBrake(killSwitch, "memory-reembed-boot-kick"');
    const at = MAIN.indexOf("memory_reembed_boot_kick_brake_failed");
    expect(start).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(start);
    expect(at - start).toBeLessThan(700);
    expect(MAIN.slice(start, at + 80)).toMatch(/\}\)\)\.catch\(\(err: unknown\) => \{\s*console\.error\(JSON\.stringify\(\{ msg: "memory_reembed_boot_kick_brake_failed"/);
  });
});
