import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX10 fiksrunde 1 (F5): de tre nye voice-variablene er dokumentert i `.env.example` som KOMMENTERTE linjer (samme moenster som
 * de andre `JARVIS_VOICE_*`), uten ekte verter.
 */
const envExample = readFileSync(fileURLToPath(new URL("../../../.env.example", import.meta.url)), "utf8");

describe("F5: .env.example dokumenterer de tre nye voice-variablene", () => {
  for (const name of ["JARVIS_VOICE_ALLOWED_ORIGINS", "JARVIS_VOICE_TRUSTED_PROXIES", "JARVIS_VOICE_ECHO_WINDOW_MS"]) {
    it(`${name} finnes som kommentert linje (aldri aktiv)`, () => {
      const lines = envExample.split("\n").filter((l) => l.includes(name));
      expect(lines.some((l) => l.startsWith(`# ${name}=`))).toBe(true);
      expect(lines.some((l) => l.startsWith(`${name}=`))).toBe(false);
    });
  }

  it("eksemplene bruker kun reserverte eksempelnavn og dokumentasjonsadresser", () => {
    const values = envExample
      .split("\n")
      .filter((l) => /^# JARVIS_VOICE_(ALLOWED_ORIGINS|TRUSTED_PROXIES)=/u.test(l))
      .join("\n");
    expect(values).toMatch(/example\.test/u);
    expect(values).not.toMatch(/\.(com|net|org|no)\b/u);
  });
});
