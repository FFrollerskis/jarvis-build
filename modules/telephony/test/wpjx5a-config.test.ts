import { describe, expect, it } from "vitest";
import { DEFAULT_TELEPHONY_RETENTION_DAYS, InvalidTelephonyConfigError, parseTelephonyConfig } from "../src/config.ts";

/** WP-JX5a: flaggene. Bare det EKSAKTE `on` slår på; AV leser ingenting annet (byte-identisk atferd, også når andre variabler er ugyldige); den falske leverandøren nektes i produksjon. */
const DEV = { production: false };

describe("telefonikonfigurasjon", () => {
  it("kun det eksakte `on` slår på", () => {
    for (const value of [undefined, "", "off", "ON", "On", "true", "1", "yes", " on", "on "]) {
      expect(parseTelephonyConfig({ JARVIS_TELEPHONY: value }, DEV), JSON.stringify(value)).toEqual({ enabled: false, provider: null, retention_days: DEFAULT_TELEPHONY_RETENTION_DAYS });
    }
    expect(parseTelephonyConfig({ JARVIS_TELEPHONY: "on" }, DEV)).toEqual({ enabled: true, provider: null, retention_days: DEFAULT_TELEPHONY_RETENTION_DAYS });
  });

  it("AV: ingen andre variabler leses (heller ikke ugyldige)", () => {
    expect(parseTelephonyConfig({ JARVIS_TELEPHONY_PROVIDER: "twilio", JARVIS_TELEPHONY_RETENTION_DAYS: "abc" }, { production: true })).toMatchObject({ enabled: false });
  });

  it("leverandør: kun `fake`, aldri i produksjon; tom = ingen", () => {
    const on = { JARVIS_TELEPHONY: "on" };
    expect(parseTelephonyConfig({ ...on, JARVIS_TELEPHONY_PROVIDER: "fake" }, DEV).provider).toBe("fake");
    expect(parseTelephonyConfig({ ...on, JARVIS_TELEPHONY_PROVIDER: "" }, { production: true }).provider).toBeNull();
    expect(() => parseTelephonyConfig({ ...on, JARVIS_TELEPHONY_PROVIDER: "fake" }, { production: true })).toThrow(InvalidTelephonyConfigError);
    expect(() => parseTelephonyConfig({ ...on, JARVIS_TELEPHONY_PROVIDER: "twilio" }, DEV)).toThrow(InvalidTelephonyConfigError);
  });

  it("oppbevaringstid: heltall 1-730", () => {
    const on = (days: string) => parseTelephonyConfig({ JARVIS_TELEPHONY: "on", JARVIS_TELEPHONY_RETENTION_DAYS: days }, DEV).retention_days;
    expect(on("1")).toBe(1);
    expect(on("730")).toBe(730);
    for (const bad of ["0", "731", "-1", "1.5", "abc", "1e2", "0x10", "99999"]) expect(() => on(bad), bad).toThrow(InvalidTelephonyConfigError);
  });
});
