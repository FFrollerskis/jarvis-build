import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KillSwitch, OwnerControls } from "@jarvis/policy";
import { createModelKeyBlockedCheck, createProviderPauseSource } from "../src/provider-pause.ts";

/**
 * WP-SECFIX3 (L3): kodejobbens modellnøkkel stoppes av de SAMME eierbryterne som stopper ModelGateway-rutingen (tilbakekall av nøkkelen, modellpause), og er koblet inn i workeren.
 */

function controlsWith(options: { revoked?: string[]; frozen?: string[] }) {
  const controls = new OwnerControls(new KillSwitch());
  for (const ref of options.revoked ?? []) controls.revokeCredential(ref);
  for (const target of options.frozen ?? []) controls.freezeConnector(target);
  return controls;
}

describe("createModelKeyBlockedCheck (kodejobbens modellnøkkel)", () => {
  it("åpen: verken tilbakekalt eller pauset", async () => {
    const controls = controlsWith({});
    const check = createModelKeyBlockedCheck(controls, createProviderPauseSource(controls));
    expect(await check("ANTHROPIC_API_KEY")).toBe(false);
  });

  it("nøkkelen selv tilbakekalt (revoke_credential)", async () => {
    const controls = controlsWith({ revoked: ["ANTHROPIC_API_KEY"] });
    const check = createModelKeyBlockedCheck(controls, createProviderPauseSource(controls));
    expect(await check("ANTHROPIC_API_KEY")).toBe(true);
  });

  it("leverandøren pauset (model:anthropic frosset) selv om nøkkelen ikke er tilbakekalt", async () => {
    const controls = controlsWith({ frozen: ["model:anthropic"] });
    const check = createModelKeyBlockedCheck(controls, createProviderPauseSource(controls));
    expect(await check("ANTHROPIC_API_KEY")).toBe(true);
  });

  it("en ANNEN leverandør pauset (model:openai) stopper ikke Claude Code", async () => {
    const controls = controlsWith({ frozen: ["model:openai"], revoked: ["OPENAI_API_KEY"] });
    const check = createModelKeyBlockedCheck(controls, createProviderPauseSource(controls));
    expect(await check("ANTHROPIC_API_KEY")).toBe(false);
  });

  it("en annen KONFIGURERT ref (ikke leverandørens registrerte nøkkel) som er tilbakekalt stopper også, uten at leverandøren er pauset", async () => {
    const controls = controlsWith({ revoked: ["JARVIS_EGEN_MODELLNOKKEL"] });
    const check = createModelKeyBlockedCheck(controls, createProviderPauseSource(controls));
    expect(await check("JARVIS_EGEN_MODELLNOKKEL")).toBe(true);
    expect(await check("ANTHROPIC_API_KEY")).toBe(false);
  });

  it("lest live: en frys satt ETTER at sjekken ble laget gjelder umiddelbart, og gjenopptak åpner igjen", async () => {
    const controls = controlsWith({});
    const check = createModelKeyBlockedCheck(controls, createProviderPauseSource(controls));
    expect(await check("ANTHROPIC_API_KEY")).toBe(false);
    controls.freezeConnector("model:anthropic");
    expect(await check("ANTHROPIC_API_KEY")).toBe(true);
    controls.unfreezeConnector("model:anthropic");
    expect(await check("ANTHROPIC_API_KEY")).toBe(false);
  });
});

describe("worker-main.ts kobler modellnøkkel-sjekken inn i kodejobben", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/worker-main.ts", import.meta.url)), "utf8");

  it("claudeCodeCredential har isRevoked fra createModelKeyBlockedCheck over de EKTE eierkontrollene", () => {
    expect(source).toMatch(/claudeCodeCredential:\s*\{\s*secretProvider:\s*new EnvSecretProvider\(\),\s*isRevoked:\s*createModelKeyBlockedCheck\(ownerControls,\s*createProviderPauseSourceFromPool\(pool\)\)\s*\}/);
  });
});
