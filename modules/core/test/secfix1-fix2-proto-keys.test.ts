import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { BOUND_DETAIL_MAX_CHARS, describeBoundCall } from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F3): sammendragsstien (`allowBulkDigest`) kontrollerer ALLE felt som ikke er registrert masseinnhold med de samme strenge kontrollene som den vanlige stien, også nøkler som heter det samme som innebygde
 * objektegenskaper (`__proto__`, `constructor`, `prototype`) og som kommer fra `JSON.parse` (der `__proto__` er en vanlig egen nøkkel). Før fiksen ble en slik nøkkel utelatt fra kontrollen, men likevel vist på kortet.
 */
const cp = (code: number): string => String.fromCodePoint(code);
const ZERO_WIDTH = cp(0x200b);
const RLO = cp(0x202e);
const on = (tool_id: string, action: string) => ({ allowBulkDigest: true, tool_id, action });
const fromJson = (text: string): Record<string, JsonValue> => JSON.parse(text) as Record<string, JsonValue>;
const BIG = "x".repeat(BOUND_DETAIL_MAX_CHARS + 1000);
const detailOf = (r: ReturnType<typeof describeBoundCall>): string => {
  if (!r.ok) throw new Error(`denied:${r.reason}`);
  return r.detail;
};

describe("F3: nøkler som heter som innebygde egenskaper kontrolleres også i sammendragsstien", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    it(`${key} med usynlig tegn i verdien: avvist i sammendragsstien som i den strenge stien`, () => {
      const params = fromJson(`{"path":"/p","content":"${BIG}","${key}":"ab${ZERO_WIDTH}cd"}`);
      expect(Object.keys(params)).toContain(key);
      expect(describeBoundCall(params)).toEqual({ ok: false, reason: "hidden_characters" });
      expect(describeBoundCall(params, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "hidden_characters" });
      expect(describeBoundCall(params, on("drive", "create_file"))).toEqual({ ok: false, reason: "hidden_characters" });
    });

    it(`${key} med bidi-overstyring i en nøstet verdi: avvist i sammendragsstien`, () => {
      const params = fromJson(`{"path":"/p","content":"${BIG}","${key}":{"a":["ok","x${RLO}y"]}}`);
      expect(describeBoundCall(params, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "hidden_characters" });
    });

    it(`${key} med synlig verdi: vises nøyaktig én gang, og kortet er ellers som vanlig`, () => {
      const params = fromJson(`{"path":"/p","content":"${BIG}","${key}":"synlig verdi"}`);
      const res = describeBoundCall(params, on("dropbox", "upload_file"));
      expect(res.ok).toBe(true);
      const lines = detailOf(res).split("\n");
      expect(lines.filter((l) => l.startsWith(`${key}: `))).toEqual([`${key}: synlig verdi`]);
      expect(lines).toContain("path: /p");
      expect(lines.filter((l) => l.startsWith("Innhold (content): "))).toHaveLength(1);
      if (res.ok) expect(res.bulk_digest_keys).toEqual(["content"]);
    });

    it(`${key} med for stor verdi: too_large_for_card i begge stier`, () => {
      const params = fromJson(`{"path":"/p","content":"${BIG}","${key}":"${"y".repeat(9000)}"}`);
      expect(describeBoundCall(params)).toEqual({ ok: false, reason: "too_large_for_card" });
      expect(describeBoundCall(params, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "too_large_for_card" });
    });

    it(`${key} med for dypt nøstet verdi: too_complex_for_card i begge stier`, () => {
      const deep = `${'{"a":'.repeat(14)}1${"}".repeat(14)}`;
      const params = fromJson(`{"path":"/p","content":"${BIG}","${key}":${deep}}`);
      expect(describeBoundCall(params)).toEqual({ ok: false, reason: "too_complex_for_card" });
      expect(describeBoundCall(params, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "too_complex_for_card" });
    });
  }

  it("et usynlig tegn i en vanlig, ikke-registrert nøkkel avvises fortsatt i sammendragsstien", () => {
    const params = fromJson(`{"path":"/p","content":"${BIG}","notat":"a${ZERO_WIDTH}b"}`);
    expect(describeBoundCall(params, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "hidden_characters" });
  });

  it("vanlige nøkler er uendret: samme linjer, i samme rekkefølge som den strenge stien viser dem", () => {
    const params: Record<string, JsonValue> = { to: "a@example.test", path: "/p", subject: "emne", content: BIG, overwrite: false };
    const res = describeBoundCall(params, on("dropbox", "upload_file"));
    const lines = detailOf(res).split("\n");
    const strictLines = detailOf(describeBoundCall({ to: params["to"]!, path: "/p", subject: "emne", overwrite: false })).split("\n");
    expect(lines.filter((l) => !l.startsWith("Innhold (content): "))).toEqual(strictLines);
    expect(lines.findIndex((l) => l.startsWith("Innhold (content): "))).toBeGreaterThan(0);
    if (res.ok) expect(res.bulk_digest_keys).toEqual(["content"]);
  });
});
