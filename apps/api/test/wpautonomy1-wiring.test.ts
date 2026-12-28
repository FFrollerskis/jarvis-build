import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { applyStepUpBindingGate, describeStepUpBinding } from "@jarvis/contracts";
import { describe, expect, it } from "vitest";
import { assertAutonomyGrantDependencies, autonomyGrantEnabled } from "../src/control-center/shared.ts";

/**
 * WP-AUTONOMY1: koblingen av eierens vei til å gi/gjenopprette autonomi. Flagget er AV som standard, virker kun sammen med tilbakekallet og kanalbindingen i `enforce`, og ALT i `main.ts` henger på det ene
 * avledede flagget (`autonomyGrantOn`) - ingen del av veien kobles inn utenom. At flagget når api-containeren (og ingen andre tjenester) voktes av `wph1-control-env.test.ts`.
 */
const MAIN = readFileSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)), "utf8");
const GRANT = "JARVIS_CONTROL_AUTONOMY_GRANT";
const BOTH_ON = { [GRANT]: "on", JARVIS_CONTROL_AUTONOMY_REVOKE: "on" };
const gated = (env: Record<string, string>) => applyStepUpBindingGate(env);
const enabled = (env: Record<string, string>): boolean => autonomyGrantEnabled(gated(env).env);

describe("flagget: AV som standard, eksakt «on», og bundet til tilbakekallet og kanalbindingen", () => {
  it("uten flagg, uten tilbakekall eller med en annen skrivemåte er veien AV (også i enforce)", () => {
    const enforce = { JARVIS_STEPUP_CHANNEL_BINDING: "enforce" };
    expect(enabled({ ...enforce })).toBe(false);
    expect(enabled({ ...enforce, [GRANT]: "on" })).toBe(false);
    expect(enabled({ ...enforce, JARVIS_CONTROL_AUTONOMY_REVOKE: "on" })).toBe(false);
    for (const value of ["true", "1", "ON", " on ", "enabled", ""]) expect(enabled({ ...enforce, ...BOTH_ON, [GRANT]: value }), JSON.stringify(value)).toBe(false);
    expect(enabled({ ...enforce, ...BOTH_ON })).toBe(true);
  });

  it("uten `enforce` har flagget ingen effekt, og det vises som blokkert; tilbakekallet (strammer inn) påvirkes ikke", () => {
    for (const binding of [undefined, "", "observe", "ENFORCE", "enforce ", "påslått"]) {
      const env = { ...BOTH_ON, ...(binding !== undefined ? { JARVIS_STEPUP_CHANNEL_BINDING: binding } : {}) };
      const gate = gated(env);
      expect(autonomyGrantEnabled(gate.env), String(binding)).toBe(false);
      expect(describeStepUpBinding(gate).blocked.map((b) => [b.flag, b.group]), String(binding)).toEqual([[GRANT, "autonomy_grant"]]);
      expect(gate.env["JARVIS_CONTROL_AUTONOMY_REVOKE"]).toBe("on");
    }
  });
});

describe("flagget krever tilbakekallet: det som kan gis skal kunne trekkes tilbake i samme flate", () => {
  const boots = (env: Record<string, string>) => () => assertAutonomyGrantDependencies(gated(env).env);

  it("grant uten tilbakekall stopper oppstarten i `enforce`; med begge, uten grant eller uten `enforce` (flagget har da ingen effekt) går den", () => {
    const enforce = { JARVIS_STEPUP_CHANNEL_BINDING: "enforce" };
    expect(boots({ ...enforce, [GRANT]: "on" })).toThrow(`${GRANT}=on krever JARVIS_CONTROL_AUTONOMY_REVOKE=on`);
    for (const value of ["off", "true", ""]) expect(boots({ ...enforce, [GRANT]: "on", JARVIS_CONTROL_AUTONOMY_REVOKE: value }), value).toThrow(GRANT);
    expect(boots({ ...enforce, ...BOTH_ON })).not.toThrow();
    expect(boots({ ...enforce })).not.toThrow();
    expect(boots({ ...enforce, JARVIS_CONTROL_AUTONOMY_REVOKE: "on" })).not.toThrow();
    expect(boots({ [GRANT]: "on" })).not.toThrow();
  });
});

describe("main.ts: hele veien henger på `autonomyGrantOn` (avledet av den portstyrte env-kopien)", () => {
  const code = MAIN.split("\n").filter((line) => !line.trim().startsWith("//"));
  const mentions = code.filter((line) => /autonomyGrant/.test(line) && !line.startsWith("import "));

  it("flagget avledes av den portstyrte env-kopien, aldri rå process.env", () => {
    expect(mentions.filter((line) => /const autonomyGrantOn\b/.test(line)).map((line) => line.trim())).toEqual(["const autonomyGrantOn = autonomyGrantEnabled(stepUpGate.env);"]);
    expect(MAIN).not.toMatch(/autonomyGrantEnabled\(process\.env\)/);
    expect(MAIN).not.toContain(GRANT + '"]');
  });

  it("hver kobling (motor, verktøydefinisjoner, flate, kontrollsenter) står bak `autonomyGrantOn ?` - ingen står utenfor", () => {
    const wiring = mentions.filter((line) => !/const autonomyGrantOn\b/.test(line));
    expect(wiring).toHaveLength(5);
    for (const line of wiring) expect(line, line.trim()).toContain("...(autonomyGrantOn ? ");
    const joined = wiring.join("\n");
    for (const marker of ["audit: autonomyGrantAuditInTx", "readRevoked: readRevokedAutonomyInTx", "autonomyRestore: true", "restore_autonomy_policy", "autonomyGrantAudited", "autonomyGrant: true"]) {
      expect(joined, marker).toContain(marker);
    }
    // gjenopprettingen leser den gjenopprettbare revisjonsraden, og tilbakelesingen går rett til motoren (egen rate-grense)
    expect(joined).toContain("autonomyClearAudit: autonomyClearAuditRestorableInTx");
    expect(joined).toContain("readAutonomyBindings: (identity: IdentityContext) => situationEngine.listAutonomyPolicies(identity.tenant_id, identity.memory_space_id as MemorySpace)");
  });

  it("oppstartsvakten kjøres på den portstyrte kopien før flagget avledes, og utvidende fjerning krever step-up kun der kanalbindingen håndheves", () => {
    const text = code.join("\n");
    expect(text.indexOf("assertAutonomyGrantDependencies(stepUpGate.env);")).toBeGreaterThan(-1);
    expect(text.indexOf("assertAutonomyGrantDependencies(stepUpGate.env);")).toBeLessThan(text.indexOf("const autonomyGrantOn ="));
    expect(code.filter((line) => line.includes("stepUpForWidening")).map((line) => line.trim())).toEqual(["stepUpForWidening: stepUpGate.setting.enforced,"]);
  });
});
