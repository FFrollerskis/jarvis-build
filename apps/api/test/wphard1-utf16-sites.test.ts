import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { requestDigest } from "@jarvis/contracts";
import { telegramClassDNotifier } from "@jarvis/tool-gateway";
import { createTelegramNotifier } from "../src/follow-up-push.ts";

/** Velformet UTF-16 (ingen ensomme surrogater); `String.prototype.isWellFormed` finnes ikke i prosjektets TS-lib. */
const isWellFormed = (text: string): boolean => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

/**
 * WP-HARD1 (T1b DA-1): UTF-16-kutt som kan lage et ensomt surrogat FØR teksten blir en `telegram.notify`/`tasks.delegate_background_task`-parameter (som digesten avviser med `request_digest_invalid:lone_surrogate` i `enforce`).
 * (1) `createTelegramNotifier` (oppfølgingspush) og `telegramClassDNotifier` (klasse D-varsling) mot en fake gateway: for HVER posisjon rundt grensen er meldingen velformet og gir en gyldig digest.
 * (2) Kildevakt: ingen `parameters: { … .slice(…) }` på tekst i produktkoden (de to stedene som er innebygd i `main.ts` og `chat-jobs.ts` kan ikke nås uten full oppstart; vakten pinner at de bruker `clipUtf16Safe`).
 */
const EMOJI = String.fromCodePoint(0x1f600);
const identity: IdentityContext = { person_id: "person-x", tenant_id: "tenant-x", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "api", auth_strength: "active" };
const digestOk = (message: string): boolean => {
  try { requestDigest({ tool_id: "telegram", action: "notify", parameters: { message }, tenant_id: "t", person_id: "p" }); return true; } catch { return false; }
};
const root = join(import.meta.dirname, "..", "..", "..");

describe("(1) oppfølgingspush og klasse D-varsling kutter aldri midt i et surrogatpar", () => {
  it("createTelegramNotifier: emoji ved HVER posisjon rundt 3900-grensen gir en velformet melding og en gyldig digest", async () => {
    let boundaryHits = 0;
    for (let k = 3890; k <= 3902; k += 1) {
      const sent: string[] = [];
      const notifier = createTelegramNotifier({ gateway: { execute: async (req) => { sent.push(String((req.parameters as { message?: string }).message)); return { ok: true, external_id: "e" } as never; } }, identity });
      await notifier.notify("x".repeat(k) + EMOJI + "y".repeat(50), { idempotency_key: `k-${k}` });
      const msg = sent[0]!;
      expect(isWellFormed(msg), `k=${k}`).toBe(true);
      expect(msg.length).toBeLessThanOrEqual(3900);
      expect(digestOk(msg), `k=${k}`).toBe(true);
      if (msg.length === 3899) boundaryHits += 1; // paret ville blitt delt: det tas ikke med
      if (k === 3898) expect(msg).toBe("x".repeat(3898) + EMOJI); // paret passer nøyaktig i 3 900 enheter
      if (k === 3899) expect(msg).toBe("x".repeat(3899));
    }
    expect(boundaryHits, "minst én posisjon delte paret ved grensen").toBe(1);
  });

  it("telegramClassDNotifier: samme egenskap for den klasse D-varselen", async () => {
    let boundaryHits = 0;
    for (let k = 3600; k <= 3900; k += 1) {
      const sent: string[] = [];
      const notifier = telegramClassDNotifier({
        execute: async (req) => { sent.push(String((req.parameters as { message?: string }).message)); return { ok: true, external_id: "e" } as never; },
        secrets: { get: async () => "v" }, identity
      });
      await notifier.notify({
        tenant_id: "tenant-x", person_id: "person-x", tool_id: "gen", action: "mutate", outcome: "executed", external_id: "ext", idempotency_key: "key-1",
        recovery: "x".repeat(k) + EMOJI + "y".repeat(80), at: "2026-12-01T00:00:00Z"
      });
      const msg = sent[0]!;
      expect(isWellFormed(msg), `k=${k}`).toBe(true);
      expect(msg.length).toBeLessThanOrEqual(3900);
      expect(digestOk(msg), `k=${k}`).toBe(true);
      if (msg.length === 3899) boundaryHits += 1;
    }
    expect(boundaryHits, "minst én posisjon traff paret ved grensen").toBeGreaterThanOrEqual(1);
  });
});

describe("(2) kildevakt: tekst som blir verktøyparameter kuttes aldri med rå .slice/.substring (bruk clipUtf16Safe)", () => {
  const FILES = ["apps/api/src/main.ts", "apps/api/src/follow-up-push.ts", "apps/api/src/chat-jobs.ts", "modules/tool-gateway/src/class-d-pipeline.ts", "modules/situations/src/service.ts"];
  it("`parameters: { …slice(` finnes ikke i de kjente stedene, og de bruker clipUtf16Safe", () => {
    for (const file of FILES) {
      const text = readFileSync(join(root, file), "utf8");
      expect(/parameters: \{[^}\n]*\.(?:slice|substring|substr)\(/.test(text), `${file}: rå kutt i en parameter`).toBe(false);
      expect(/message: [^,}\n]*\.(?:slice|substring|substr)\(/.test(text), `${file}: rå kutt av en melding`).toBe(false);
      expect(text, file).toContain("clipUtf16Safe(");
    }
    const main = readFileSync(join(root, "apps/api/src/main.ts"), "utf8");
    expect(main).toContain("message: clipUtf16Safe(text, 3900)");
    expect(main).toContain("prompt: clipUtf16Safe(prompt, 2000)");
    expect(readFileSync(join(root, "apps/api/src/chat-jobs.ts"), "utf8")).toContain("notify(clipUtf16Safe(text, 900))");
  });

  it("hele repoet: ingen `parameters: { … .slice(` på tekst i produktkode (apps/modules/packages src)", () => {
    const hits = execSync(String.raw`git grep -nE "parameters: \{[^}]*\.(slice|substring|substr)\(" -- 'apps/*/src/*.ts' 'modules/*/src/*.ts' 'modules/*/src/**/*.ts' 'packages/*/src/*.ts' || true`, { cwd: root, encoding: "utf8" }).trim();
    expect(hits, `rå kutt i en verktøyparameter:\n${hits}`).toBe("");
  });
});
