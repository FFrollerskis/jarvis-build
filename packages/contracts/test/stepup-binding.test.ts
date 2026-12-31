import { describe, expect, it } from "vitest";
import {
  STEPUP_BINDING_NOT_ENFORCED,
  STEPUP_BOUND_FLAG_GROUPS,
  STEPUP_CHANNEL_BINDING_ENV,
  applyStepUpBindingGate,
  describeStepUpBinding,
  parseStepUpBindingMode,
  stepUpBindingStatusLine
} from "../src/index.ts";

/**
 * WP-S1 K4/K5: modusen og den fail-closed koblingen til høyrisiko-flaggene. Registeret over flaggene er skrevet ut for hånd her (uavhengig av implementasjonen), slik at et flagg som legges til/fjernes i registeret
 * uten at denne testen følger med, feiler.
 */
const EXPECTED_FLAGS: Record<string, readonly string[]> = {
  personal: [
    "JARVIS_PERSONAL_HOME_CRITICAL", "JARVIS_PERSONAL_CAR", "JARVIS_PERSONAL_FAMILY", "JARVIS_PERSONAL_HEALTH_INGEST", "JARVIS_PERSONAL_APPLE_DAV", "JARVIS_PERSONAL_FINANCE_READ", "JARVIS_PERSONAL_CONTEXT"
  ],
  growth_write: ["JARVIS_GROWTH_WRITE_PLATFORMS"],
  comms_outbound: ["JARVIS_COMMS_OUTBOUND", "JARVIS_COMMS_VENDOR_READS", "JARVIS_COMMS_CALLS", "JARVIS_COMMS_CONTACTS", "JARVIS_COMMS_MEETINGS"],
  situation_signals: ["JARVIS_SITUATION_SIGNALS"],
  // WP-MC1a fiks-runde 1 (B-M2): en IdP-kobling er stien til innlogging som en person, og koblingsruten bruker step-up; flagget er bundet til kanalbindingen som de fire eldre familiene.
  oidc_identity_links: ["JARVIS_OIDC"],
  // WP-UI1 (UI1a): eier-flaten (hovedbryteren og flatelisten) er bundet til kanalbindingen: skriving fra flaten krever step-up fra en eier-kanal.
  owner_ui: ["JARVIS_OWNER_UI", "JARVIS_OWNER_UI_SURFACES"],
  // WP-WIRE-FIN: eierbetalinger (opprettelse av betalingsintensjoner og oppslag av eierens egne intensjoner) er bundet til kanalbindingen: kanalen `web` og step-up må være sanne.
  finance_owner_payments: ["JARVIS_FINANCE_OWNER_PAYMENTS"],
  // WP-AUTONOMY1: eierens opprettelse/gjenoppretting av autonomi-bindinger LØSNER en sperre: skrivingen er bundet til kanalbindingen (kanalen og step-up må være sanne). Tilbakekallet (innstramming) er bevisst ikke bundet.
  autonomy_grant: ["JARVIS_CONTROL_AUTONOMY_GRANT"],
  // WP-JX5a: eierens telefoniflate (overføringsnummer og ringing) er bundet til kanalbindingen: kanalen og step-up må være sanne.
  telephony: ["JARVIS_TELEPHONY"]
};
const ALL_FLAGS = Object.values(EXPECTED_FLAGS).flat();

describe("WP-S1 K4: modusparseren (standard observe, aldri enforce ved en feiltolkning)", () => {
  it("usatt, tom og eksakt `observe` gir observe uten ugyldig verdi", () => {
    for (const raw of [undefined, "", "observe"]) expect(parseStepUpBindingMode(raw)).toEqual({ mode: "observe", enforced: false, invalid_value: null });
  });

  it("eksakt `enforce` gir enforce", () => {
    expect(parseStepUpBindingMode("enforce")).toEqual({ mode: "enforce", enforced: true, invalid_value: null });
  });

  it("alt annet gir observe OG meldes som ugyldig (en skrivefeil kan aldri stille gi enforce, og aldri en krasj)", () => {
    for (const raw of ["enforced", "ENFORCE", "Enforce", " enforce", "enforce ", "enforce\n", "on", "true", "1", "yes", "enforce,observe", "observe ", "off", "0", "strict"]) {
      const s = parseStepUpBindingMode(raw);
      expect(s.mode, raw).toBe("observe");
      expect(s.enforced, raw).toBe(false);
      expect(s.invalid_value, raw).not.toBeNull();
    }
  });

  it("den ugyldige verdien vises avkortet og uten kontrolltegn (kun synlig ASCII), så status/logg ikke kan forfalskes", () => {
    const s = parseStepUpBindingMode("enf\norce\u0007" + "x".repeat(200));
    expect(s.invalid_value).not.toBeNull();
    expect((s.invalid_value as string).length).toBeLessThanOrEqual(40);
    expect(s.invalid_value).toMatch(/^[\x21-\x7e]+$/);
  });
});

describe("WP-S1 K4: den fail-closed porten", () => {
  it("registeret dekker NØYAKTIG de forventede flaggene (verifisert mot koden i apps/api/test/wps1-stepup-gate-wiring.test.ts)", () => {
    const actual = Object.fromEntries(STEPUP_BOUND_FLAG_GROUPS.map((g) => [g.id, g.flags.map((f) => f.name)]));
    expect(actual).toEqual(EXPECTED_FLAGS);
    expect(new Set(ALL_FLAGS).size).toBe(ALL_FLAGS.length);
  });

  it("observe: HVERT flagg som er på blokkeres med årsaken stepup_binding_not_enforced, og fjernes fra den effektive miljø-kopien", () => {
    for (const flag of ALL_FLAGS) {
      const source = { [flag]: flag === "JARVIS_GROWTH_WRITE_PLATFORMS" ? "google_ads,meta_ads" : "on", JARVIS_UNRELATED: "x" };
      const gate = applyStepUpBindingGate(source);
      expect(gate.setting.mode, flag).toBe("observe");
      expect(gate.blocked.map((b) => b.flag), flag).toEqual([flag]);
      expect(gate.blocked[0]?.reason, flag).toBe(STEPUP_BINDING_NOT_ENFORCED);
      expect(gate.env[flag], flag).toBeUndefined();
      expect(flag in gate.env, flag).toBe(false);
      expect(gate.env["JARVIS_UNRELATED"], flag).toBe("x");
      expect(source[flag as keyof typeof source], "originalen røres aldri").toBeDefined();
    }
  });

  it("observe: ALLE flagg på samtidig gir alle blokkert, ingen igjen i den effektive kopien", () => {
    const source: Record<string, string> = Object.fromEntries(ALL_FLAGS.map((f) => [f, f === "JARVIS_GROWTH_WRITE_PLATFORMS" ? "ga4" : "on"]));
    const gate = applyStepUpBindingGate(source);
    expect(gate.blocked.map((b) => b.flag).sort()).toEqual([...ALL_FLAGS].sort());
    for (const f of ALL_FLAGS) expect(f in gate.env).toBe(false);
  });

  it("observe: et `on`-flagg som ikke er eksakt på (usatt, tom, `off`, `true`, `1`, `ON`) er ikke «blokkert» (ingenting var slått på), men fjernes likevel fra den effektive kopien", () => {
    for (const value of [undefined, "", "off", "true", "1", "ON", "yes", "   "]) {
      const gate = applyStepUpBindingGate({ JARVIS_PERSONAL_HOME_CRITICAL: value, JARVIS_SITUATION_SIGNALS: value });
      expect(gate.blocked.map((b) => b.flag), String(value)).toEqual([]);
      expect("JARVIS_PERSONAL_HOME_CRITICAL" in gate.env).toBe(false);
      expect("JARVIS_SITUATION_SIGNALS" in gate.env).toBe(false);
    }
  });

  it("observe: plattformlisten (`list`) regnes som slått på når den er ikke-tom (selv en ukjent plattform: eieren skal se at variabelen står der), men ikke når den er usatt/tom/blank", () => {
    for (const value of [undefined, "", "   "]) {
      const gate = applyStepUpBindingGate({ JARVIS_GROWTH_WRITE_PLATFORMS: value });
      expect(gate.blocked, String(value)).toEqual([]);
      expect("JARVIS_GROWTH_WRITE_PLATFORMS" in gate.env).toBe(false);
    }
    for (const value of ["ga4", " google_ads , meta_ads ", "ukjent"]) {
      const gate = applyStepUpBindingGate({ JARVIS_GROWTH_WRITE_PLATFORMS: value });
      expect(gate.blocked.map((b) => b.flag), value).toEqual(["JARVIS_GROWTH_WRITE_PLATFORMS"]);
      expect("JARVIS_GROWTH_WRITE_PLATFORMS" in gate.env).toBe(false);
    }
  });

  it("observe: `on` med mellomrom i endene (som comms-parseren godtar) regnes som slått på og blokkeres", () => {
    const gate = applyStepUpBindingGate({ JARVIS_COMMS_OUTBOUND: " on ", JARVIS_PERSONAL_CAR: "on " });
    expect(gate.blocked.map((b) => b.flag).sort()).toEqual(["JARVIS_COMMS_OUTBOUND", "JARVIS_PERSONAL_CAR"]);
  });

  it("enforce: ingenting blokkeres, og den effektive kopien er LIK originalen (men et eget objekt)", () => {
    const source = { [STEPUP_CHANNEL_BINDING_ENV]: "enforce", JARVIS_PERSONAL_HOME_CRITICAL: "on", JARVIS_GROWTH_WRITE_PLATFORMS: "ga4", JARVIS_COMMS_OUTBOUND: "on", JARVIS_SITUATION_SIGNALS: "on", JARVIS_X: "1" };
    const gate = applyStepUpBindingGate(source);
    expect(gate.setting.enforced).toBe(true);
    expect(gate.blocked).toEqual([]);
    expect(gate.env).toEqual(source);
    expect(gate.env).not.toBe(source);
  });

  it("ugyldig modusverdi (skrivefeil) gir observe-oppførsel: flaggene blokkeres (aldri en stille effekt), og verdien meldes", () => {
    const gate = applyStepUpBindingGate({ [STEPUP_CHANNEL_BINDING_ENV]: "enforced", JARVIS_PERSONAL_CAR: "on" });
    expect(gate.setting).toEqual({ mode: "observe", enforced: false, invalid_value: "enforced" });
    expect(gate.blocked.map((b) => b.flag)).toEqual(["JARVIS_PERSONAL_CAR"]);
  });

  it("uten noen flagg på (flagg AV): den effektive kopien er LIK originalen bortsett fra at de bundne navnene ikke finnes, og blocked er tom = identisk med main", () => {
    const source = { JARVIS_TENANT_ID: "t", JARVIS_API_PORT: "3010", JARVIS_COMMS_CHANNELS: "slack", JARVIS_SITUATION_HOME: "on" };
    const gate = applyStepUpBindingGate(source);
    expect(gate.blocked).toEqual([]);
    expect(gate.env).toEqual(source);
  });

  it("underflagg som ikke er i registeret røres ikke (JARVIS_SITUATION_HOME gjelder kun under hovedbryteren; JARVIS_COMMS_CHANNELS er ren konfigurasjon)", () => {
    const gate = applyStepUpBindingGate({ JARVIS_SITUATION_HOME: "on", JARVIS_COMMS_CHANNELS: "slack,sms", JARVIS_GROWTH_WRITE_TARGETS: "ga4:123456", JARVIS_PERSONAL_HOME_TARGETS: "lock.x" });
    expect(gate.env).toEqual({ JARVIS_SITUATION_HOME: "on", JARVIS_COMMS_CHANNELS: "slack,sms", JARVIS_GROWTH_WRITE_TARGETS: "ga4:123456", JARVIS_PERSONAL_HOME_TARGETS: "lock.x" });
  });

  it("describeStepUpBinding gir kun modus, ugyldig verdi og blokkerte flaggnavn (ingen verdier)", () => {
    const gate = applyStepUpBindingGate({ JARVIS_PERSONAL_CAR: "on", JARVIS_GROWTH_WRITE_PLATFORMS: "google_ads", JARVIS_GROWTH_WRITE_TARGETS: "google_ads:1234567890" });
    const d = describeStepUpBinding(gate);
    expect(d).toEqual({
      mode: "observe", enforced: false, invalid_value: null,
      blocked: [
        { flag: "JARVIS_PERSONAL_CAR", group: "personal", reason: "stepup_binding_not_enforced" },
        { flag: "JARVIS_GROWTH_WRITE_PLATFORMS", group: "growth_write", reason: "stepup_binding_not_enforced" }
      ]
    });
    expect(JSON.stringify(d)).not.toContain("1234567890");
  });
});

describe("WP-S1 fiks-runde 1 (B-L6): stepup:-linjen i eierens Telegram-/status", () => {
  const line = (env: Record<string, string | undefined>): string => stepUpBindingStatusLine(describeStepUpBinding(applyStepUpBindingGate(env)));

  it("observe uten blokkerte flagg: kun revisjon; enforce: kanalbinding på", () => {
    expect(line({})).toBe("stepup: observe; kun revisjon, ingen blokkerte flagg");
    expect(line({ [STEPUP_CHANNEL_BINDING_ENV]: "observe" })).toBe("stepup: observe; kun revisjon, ingen blokkerte flagg");
    expect(line({ [STEPUP_CHANNEL_BINDING_ENV]: "enforce" })).toBe("stepup: enforce; kanalbinding på");
  });

  it("blokkerte flagg vises med antall og NAVN (aldri verdier), i registerets rekkefølge", () => {
    const text = line({ JARVIS_PERSONAL_CAR: "on", JARVIS_GROWTH_WRITE_PLATFORMS: "google_ads", JARVIS_GROWTH_WRITE_TARGETS: "google_ads:1234567890" });
    expect(text).toBe("stepup: observe; 2 flagg uten effekt fordi enforce mangler: JARVIS_PERSONAL_CAR, JARVIS_GROWTH_WRITE_PLATFORMS");
    expect(text).not.toContain("1234567890");
    expect(text).not.toContain("google_ads");
    // med enforce er ingenting blokkert, selv om flaggene står på
    expect(line({ [STEPUP_CHANNEL_BINDING_ENV]: "enforce", JARVIS_PERSONAL_CAR: "on" })).toBe("stepup: enforce; kanalbinding på");
  });

  it("ugyldig modusverdi: sier det uten å gjenta verdien, og blokkerte flagg vises fortsatt", () => {
    const text = line({ [STEPUP_CHANNEL_BINDING_ENV]: "Enforce-hemmelig-skrivefeil", JARVIS_COMMS_OUTBOUND: "on" });
    expect(text).toBe("stepup: observe; ugyldig modusverdi (behandlet som observe); 1 flagg uten effekt fordi enforce mangler: JARVIS_COMMS_OUTBOUND");
    expect(text).not.toContain("hemmelig");
  });

  it("alltid én linje som begynner med `stepup:` (ingen linjeskift, ingen kommentarmarkører)", () => {
    for (const env of [{}, { [STEPUP_CHANNEL_BINDING_ENV]: "enforce" }, { JARVIS_PERSONAL_CAR: "on", JARVIS_COMMS_OUTBOUND: "on" }, { [STEPUP_CHANNEL_BINDING_ENV]: "x\ny" }]) {
      const text = line(env);
      expect(text.startsWith("stepup: ")).toBe(true);
      expect(text).not.toMatch(/[\r\n]/);
      expect(text).not.toContain("/" + "*");
      expect(text).not.toContain("*" + "/");
    }
  });
});

describe("WP-MC1a fiks-runde 1 (B-M2): JARVIS_OIDC er bundet til kanalbindingen (gruppen oidc_identity_links)", () => {
  const OIDC = "JARVIS_OIDC";

  it("gruppen finnes med NØYAKTIG ett flagg, `on`-typen, og en begrunnelse som nevner koblingsruten", () => {
    const group = STEPUP_BOUND_FLAG_GROUPS.find((g) => g.id === "oidc_identity_links");
    expect(group, "gruppen oidc_identity_links finnes i registeret").toBeDefined();
    expect(group?.flags).toEqual([{ name: OIDC, request: "on" }]);
    expect(group?.relies_on).toContain("/owner/identity-links");
  });

  it("observe: JARVIS_OIDC=on blokkeres med stepup_binding_not_enforced og fjernes fra den effektive kopien (rutene og tjenestene bygges da aldri)", () => {
    const source = { [OIDC]: "on", JARVIS_OIDC_ISSUER: "https://idp.example.test", JARVIS_UNRELATED: "x" };
    const gate = applyStepUpBindingGate(source);
    expect(gate.blocked).toEqual([{ flag: OIDC, group: "oidc_identity_links", reason: STEPUP_BINDING_NOT_ENFORCED }]);
    expect(OIDC in gate.env).toBe(false);
    // kun hovedbryteren er bundet: den øvrige OIDC-konfigurasjonen er ren konfigurasjon og røres ikke
    expect(gate.env["JARVIS_OIDC_ISSUER"]).toBe("https://idp.example.test");
    expect(gate.env["JARVIS_UNRELATED"]).toBe("x");
    expect(source[OIDC], "originalen røres aldri").toBe("on");
  });

  it("enforce: JARVIS_OIDC=on slippes gjennom uendret, og ingenting er blokkert", () => {
    const source = { [STEPUP_CHANNEL_BINDING_ENV]: "enforce", [OIDC]: "on" };
    const gate = applyStepUpBindingGate(source);
    expect(gate.blocked).toEqual([]);
    expect(gate.env[OIDC]).toBe("on");
    expect(gate.env).toEqual(source);
  });

  it("ugyldig modusverdi (skrivefeil) gir observe-oppførsel for JARVIS_OIDC også: blokkert, aldri en stille aktivering", () => {
    for (const mode of ["enforced", "ENFORCE", " enforce", "on"]) {
      const gate = applyStepUpBindingGate({ [STEPUP_CHANNEL_BINDING_ENV]: mode, [OIDC]: "on" });
      expect(gate.setting.enforced, mode).toBe(false);
      expect(gate.blocked.map((b) => b.flag), mode).toEqual([OIDC]);
      expect(OIDC in gate.env, mode).toBe(false);
    }
  });

  it("flagget AV krever ikke enforce: usatt, tom, `off`, `true`, `ON`, `1` og blank gir ingen blokkering i noen modus (AV forblir uendret)", () => {
    for (const mode of [undefined, "observe", "enforce", "enforced"]) {
      for (const value of [undefined, "", "off", "true", "ON", "1", "   "]) {
        const gate = applyStepUpBindingGate({ [STEPUP_CHANNEL_BINDING_ENV]: mode, [OIDC]: value });
        expect(gate.blocked, `${String(mode)}/${String(value)}`).toEqual([]);
      }
    }
    // og uten OIDC-variabler i det hele tatt er porten identisk med før gruppen ble lagt til: ingenting blokkert, kopien lik originalen
    const source = { JARVIS_TENANT_ID: "t", JARVIS_API_PORT: "3010" };
    const gate = applyStepUpBindingGate(source);
    expect(gate.blocked).toEqual([]);
    expect(gate.env).toEqual(source);
  });

  it("`on` med mellomrom i endene regnes som slått på av porten (strengere enn wiringen, som tolker det som AV og melder det): blokkeres i observe", () => {
    const gate = applyStepUpBindingGate({ [OIDC]: " on " });
    expect(gate.blocked.map((b) => b.flag)).toEqual([OIDC]);
  });

  it("describeStepUpBinding og stepup:-linjen viser flaggnavnet (aldri verdien) når JARVIS_OIDC er blokkert", () => {
    const gate = applyStepUpBindingGate({ [OIDC]: "on" });
    expect(describeStepUpBinding(gate).blocked).toEqual([{ flag: OIDC, group: "oidc_identity_links", reason: STEPUP_BINDING_NOT_ENFORCED }]);
    expect(stepUpBindingStatusLine(describeStepUpBinding(gate))).toBe("stepup: observe; 1 flagg uten effekt fordi enforce mangler: JARVIS_OIDC");
  });
});

describe("WP-UI1 (UI1a): JARVIS_OWNER_UI og JARVIS_OWNER_UI_SURFACES er bundet til kanalbindingen (gruppen owner_ui)", () => {
  const MAIN = "JARVIS_OWNER_UI";
  const SURFACES = "JARVIS_OWNER_UI_SURFACES";

  it("gruppen finnes med NØYAKTIG to flagg: hovedbryteren (`on`) og flatelisten (`list`), og en begrunnelse som nevner step-up", () => {
    const group = STEPUP_BOUND_FLAG_GROUPS.find((g) => g.id === "owner_ui");
    expect(group, "gruppen owner_ui finnes i registeret").toBeDefined();
    expect(group?.flags).toEqual([{ name: MAIN, request: "on" }, { name: SURFACES, request: "list" }]);
    expect(group?.relies_on).toContain("step-up");
  });

  it("observe: begge flagg på gir begge blokkert med stepup_binding_not_enforced og fjernet fra den effektive kopien (flaten bygges aldri)", () => {
    const source = { [MAIN]: "on", [SURFACES]: "situations", JARVIS_UNRELATED: "x" };
    const gate = applyStepUpBindingGate(source);
    expect(gate.blocked).toEqual([
      { flag: MAIN, group: "owner_ui", reason: STEPUP_BINDING_NOT_ENFORCED }, { flag: SURFACES, group: "owner_ui", reason: STEPUP_BINDING_NOT_ENFORCED }
    ]);
    expect(MAIN in gate.env).toBe(false);
    expect(SURFACES in gate.env).toBe(false);
    expect(gate.env["JARVIS_UNRELATED"]).toBe("x");
    expect(source[MAIN], "originalen røres aldri").toBe("on");
  });

  it("observe: kun hovedbryteren på gir kun hovedbryteren blokkert (en tom/usatt flateliste er ikke «på»)", () => {
    for (const surfaces of [undefined, "", "   "]) {
      const gate = applyStepUpBindingGate({ [MAIN]: "on", ...(surfaces !== undefined ? { [SURFACES]: surfaces } : {}) });
      expect(gate.blocked.map((b) => b.flag), String(surfaces)).toEqual([MAIN]);
      expect(SURFACES in gate.env, String(surfaces)).toBe(false);
    }
  });

  it("enforce: begge flagg slippes gjennom uendret, og ingenting er blokkert", () => {
    const source = { [STEPUP_CHANNEL_BINDING_ENV]: "enforce", [MAIN]: "on", [SURFACES]: "situations" };
    const gate = applyStepUpBindingGate(source);
    expect(gate.blocked).toEqual([]);
    expect(gate.env).toEqual(source);
  });

  it("ugyldig modusverdi (skrivefeil) gir observe-oppførsel også for eier-flaten: blokkert, aldri en stille aktivering", () => {
    for (const mode of ["enforced", "ENFORCE", " enforce", "on"]) {
      const gate = applyStepUpBindingGate({ [STEPUP_CHANNEL_BINDING_ENV]: mode, [MAIN]: "on", [SURFACES]: "situations" });
      expect(gate.setting.enforced, mode).toBe(false);
      expect(gate.blocked.map((b) => b.flag), mode).toEqual([MAIN, SURFACES]);
      expect(MAIN in gate.env, mode).toBe(false);
      expect(SURFACES in gate.env, mode).toBe(false);
    }
  });

  it("hovedbryteren AV krever ikke enforce: usatt, tom, `off`, `true`, `ON`, `1` og blank gir ingen blokkering i noen modus", () => {
    for (const mode of [undefined, "observe", "enforce", "enforced"]) {
      for (const value of [undefined, "", "off", "true", "ON", "1", "   "]) {
        const gate = applyStepUpBindingGate({ [STEPUP_CHANNEL_BINDING_ENV]: mode, [MAIN]: value });
        expect(gate.blocked, `${String(mode)}/${String(value)}`).toEqual([]);
      }
    }
  });

  it("describeStepUpBinding og stepup:-linjen viser flaggnavnene (aldri verdiene) når eier-flaten er blokkert", () => {
    const gate = applyStepUpBindingGate({ [MAIN]: "on", [SURFACES]: "situations" });
    expect(describeStepUpBinding(gate).blocked.map((b) => b.flag)).toEqual([MAIN, SURFACES]);
    expect(stepUpBindingStatusLine(describeStepUpBinding(gate))).toBe("stepup: observe; 2 flagg uten effekt fordi enforce mangler: JARVIS_OWNER_UI, JARVIS_OWNER_UI_SURFACES");
  });
});

describe("WP-WIRE-FIN: JARVIS_FINANCE_OWNER_PAYMENTS er bundet til kanalbindingen (gruppen finance_owner_payments)", () => {
  const FLAG = "JARVIS_FINANCE_OWNER_PAYMENTS";

  it("observe og skrivefeil i modusen: flagget blokkeres med stepup_binding_not_enforced og finnes ikke i den effektive kopien; enforce slipper det gjennom", () => {
    for (const mode of [undefined, "observe", "enforced", "ENFORCE", "on"]) {
      const gate = applyStepUpBindingGate({ [STEPUP_CHANNEL_BINDING_ENV]: mode, [FLAG]: "on" });
      expect(gate.blocked, String(mode)).toEqual([{ flag: FLAG, group: "finance_owner_payments", reason: STEPUP_BINDING_NOT_ENFORCED }]);
      expect(FLAG in gate.env, String(mode)).toBe(false);
    }
    const enforced = applyStepUpBindingGate({ [STEPUP_CHANNEL_BINDING_ENV]: "enforce", [FLAG]: "on" });
    expect(enforced.blocked).toEqual([]);
    expect(enforced.env[FLAG]).toBe("on");
  });

  it("flagget AV krever ikke enforce: usatt, tom, `off`, `true`, `ON`, `1` og blank gir ingen blokkering", () => {
    for (const value of [undefined, "", "off", "true", "ON", "1", "   "]) expect(applyStepUpBindingGate({ [FLAG]: value }).blocked, String(value)).toEqual([]);
  });
});
