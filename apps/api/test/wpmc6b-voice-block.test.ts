import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { aiDataClassFor, type AiEgressCheck, type AiEgressPort, type AiEgressSubject, type AiEgressVerdict } from "@jarvis/contracts";
import { AI_VOICE_AUDITED_KEYS, voiceEgressBlock } from "../src/ai-egress-voice.ts";

/**
 * WP-MC6b: Core sin blokk til Voice Gateway (ren sammensetning over porten; databasen er bevist i `wpmc6b-boot-flow.test.ts`). Dataklassen følger minneområdet, kun de komponerte taletjenestene revideres, og `allowed` er
 * portens `allowed` - også i observe, der ingenting blokkeres.
 */
const subject: AiEgressSubject = { tenant_id: "t1", person_id: "p1", device_id: "d1" };

function port(mode: "observe" | "enforce", decide: (check: AiEgressCheck) => boolean): { port: AiEgressPort; evaluated: AiEgressCheck[]; authorized: AiEgressCheck[] } {
  const evaluated: AiEgressCheck[] = [];
  const authorized: AiEgressCheck[] = [];
  const verdict = (check: AiEgressCheck): AiEgressVerdict => {
    const allowed = decide(check);
    return { allowed, block: mode === "enforce" && !allowed, data_class: aiDataClassFor(check.sensitivity) };
  };
  return {
    evaluated,
    authorized,
    port: {
      mode,
      evaluate: async (check) => (evaluated.push(check), verdict(check)),
      authorize: async (check, _subject, context) => {
        expect(context.surface).toBe("voice_authorize");
        authorized.push(check);
        return verdict(check);
      }
    }
  };
}

const key = (c: AiEgressCheck): string => `${c.provider_id}:${c.service}`;

describe("voiceEgressBlock", () => {
  it("ved autorisasjon revideres KUN de komponerte tjenestene; resten vurderes uten revisjon; `allowed` er sortert og gjenspeiler porten", async () => {
    const p = port("enforce", (c) => c.provider_id === "openai");
    const block = await voiceEgressBlock(p.port, subject, "personal", { audit: true });
    expect(block).toEqual({ mode: "enforce", allowed: ["openai:stt", "openai:tts"] });
    expect(p.authorized.map(key).sort()).toEqual([...AI_VOICE_AUDITED_KEYS].sort());
    expect(p.evaluated.map(key).sort()).toEqual(["deepgram:stt", "elevenlabs:tts"]);
    for (const check of [...p.authorized, ...p.evaluated]) expect(check).toMatchObject({ tenant_id: "t1", locality: "external", sensitivity: "PRIVATE" });
  });

  it("revalidering (audit: false) reviderer aldri; observe viser hva enforce ville tillatt", async () => {
    const p = port("observe", () => false);
    expect(await voiceEgressBlock(p.port, subject, "business", { audit: false })).toEqual({ mode: "observe", allowed: [] });
    expect(p.authorized).toEqual([]);
    expect(p.evaluated.length).toBe(4);
    expect(p.evaluated.every((c) => c.sensitivity === "BUSINESS_CONFIDENTIAL")).toBe(true);
  });

  it("health og et ukjent minneområde regnes som hemmelig (S3 går aldri ut)", async () => {
    for (const space of ["health", "ukjent-omrade"]) {
      const p = port("enforce", () => true);
      await voiceEgressBlock(p.port, subject, space, { audit: false });
      expect(p.evaluated.every((c) => c.sensitivity === "SECRET_RESTRICTED"), space).toBe(true);
    }
  });

  it("listen over reviderte tjenester er nøyaktig de eksterne adapterne Voice Gateway komponerer i main.ts", () => {
    const source = readFileSync(join(resolve(dirname(fileURLToPath(import.meta.url)), "../../voice-gateway/src"), "main.ts"), "utf8");
    const composed = [...source.matchAll(/new ([A-Za-z]+)(?:Stt|Tts)\b/g)].map((m) => m[0].slice(4)).sort();
    expect(composed).toEqual(["LocalPiperTts", "LocalWhisperStt", "OpenAiStt", "OpenAiTts", "RemoteWhisperStt"]);
    expect([...AI_VOICE_AUDITED_KEYS].sort()).toEqual(["openai:stt", "openai:tts"]);
  });
});
