import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import {
  BOUND_DETAIL_MAX_CHARS, BULK_CONTENT_FIELDS, BULK_DIGEST_MIN_CHARS, BULK_DIGEST_PREVIEW_CHARS, BULK_FORBIDDEN_KEYS, CARD_AMOUNT_KEYS, CARD_RECIPIENT_KEYS, CARD_TARGET_KEYS,
  bulkContentKeys, describeBoundCall, summarizeCall, turnIsClean
} from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F9): masseinnhold (filinnhold, regnearkverdier) kan vises som EN sammendragslinje (lengde, sha256, første 500 tegn) - men bare for felt i det faste registeret, bare når kalleren slår det på, og bare i en ren tur.
 * Meldings- og tekstfelt kan aldri stå i registeret. Rene funksjoner.
 */
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const on = (tool_id: string, action: string) => ({ allowBulkDigest: true, tool_id, action });
const detailOf = (r: ReturnType<typeof describeBoundCall>): string => {
  if (!r.ok) throw new Error(`denied:${r.reason}`);
  return r.detail;
};

describe("F9: registeret er fast og kan aldri inneholde meldings-, tekst-, mottaker-, mål- eller beløpsfelt", () => {
  it("registeret er pinnet (en ny oppføring er en bevisst endring)", () => {
    expect(BULK_CONTENT_FIELDS.map((f) => `${f.tool_id}.${f.action}.${f.key}`).sort()).toEqual([
      "drive.create_file.content", "drive.update_content.content", "dropbox.upload_file.content", "google_sheets.update_range.values"
    ]);
  });

  it("ingen oppføring har en forbudt nøkkel", () => {
    for (const f of BULK_CONTENT_FIELDS) expect(BULK_FORBIDDEN_KEYS.includes(f.key), `${f.tool_id}.${f.action}.${f.key}`).toBe(false);
  });

  it("forbudt-listen dekker alle meldings-/tekstnøkler og alle mottaker-, mål- og beløpsnøkler", () => {
    // WP-SECFIX31: `email_address` og `domain` er mottakere ved deling og kan aldri være masseinnhold.
    for (const k of ["body", "text", "message", "subject", "html", "comment", "description", "title", "email_address", "domain", ...CARD_RECIPIENT_KEYS, ...CARD_TARGET_KEYS, ...CARD_AMOUNT_KEYS]) {
      expect(BULK_FORBIDDEN_KEYS.includes(k), k).toBe(true);
    }
  });

  it("bulkContentKeys gir kun registrerte nøkler for riktig verktøy og handling", () => {
    expect(bulkContentKeys("dropbox", "upload_file")).toEqual(["content"]);
    expect(bulkContentKeys("google_sheets", "update_range")).toEqual(["values"]);
    expect(bulkContentKeys("slack", "notify")).toEqual([]);
    expect(bulkContentKeys("email", "send")).toEqual([]);
    expect(bulkContentKeys("dropbox", "create_folder")).toEqual([]);
  });

  it("turnIsClean: kun ubetrodde grunner gjør turen uren", () => {
    expect(turnIsClean([])).toBe(true);
    expect(turnIsClean(["owner_action_tier", "restricted_turn"])).toBe(true);
    expect(turnIsClean(["untrusted_output:email.read_inbox"])).toBe(false);
    expect(turnIsClean(["owner_action_tier", "untrusted_input:voice"])).toBe(false);
  });
});

describe("F9: sammendragslinjen", () => {
  const content = `${"Førstelinje med æøå. ".repeat(5)}${"x".repeat(50_000)}`;

  it("uten alternativet (standard) er et stort filinnhold avvist som før", () => {
    expect(describeBoundCall({ path: "/a/b.txt", content })).toEqual({ ok: false, reason: "too_large_for_card" });
    expect(describeBoundCall({ path: "/a/b.txt", content }, { tool_id: "dropbox", action: "upload_file" })).toEqual({ ok: false, reason: "too_large_for_card" });
    expect(describeBoundCall({ path: "/a/b.txt", content }, { allowBulkDigest: false, tool_id: "dropbox", action: "upload_file" })).toEqual({ ok: false, reason: "too_large_for_card" });
  });

  it("med alternativet: én linje med lengde, sha256 av de bundne bytene og første 500 tegn, og kortet sier at resten ikke vises", () => {
    const res = describeBoundCall({ path: "/a/b.txt", content, overwrite: false }, on("dropbox", "upload_file"));
    expect(res.ok).toBe(true);
    const detail = detailOf(res);
    const lines = detail.split("\n");
    const line = lines.find((l) => l.startsWith("Innhold (content): "))!;
    expect(line).toBeDefined();
    expect(line).toContain(`${Array.from(content).length} tegn, sha256 ${sha(content)}.`);
    expect(line).toContain(`Første ${BULK_DIGEST_PREVIEW_CHARS} tegn: «`);
    expect(line.endsWith("». RESTEN VISES IKKE PÅ KORTET.")).toBe(true);
    const preview = /«(.*)»/.exec(line)![1]!;
    expect(preview).toBe(Array.from(content).slice(0, BULK_DIGEST_PREVIEW_CHARS).join("").trim().replace(/\s+/g, " "));
    expect(Array.from(preview).length).toBeLessThanOrEqual(BULK_DIGEST_PREVIEW_CHARS);
    // de øvrige feltene vises som før, og hele kortet er kort
    expect(lines).toContain("path: /a/b.txt");
    expect(detail).toContain("overwrite: false");
    expect(detail.length).toBeLessThanOrEqual(BOUND_DETAIL_MAX_CHARS);
    if (res.ok) expect(res.bulk_digest_keys).toEqual(["content"]);
  });

  it("sha256 er av de bundne bytene (UTF-8 av strengen), også for flerbytes-tegn", () => {
    const text = `æøå😀${"y".repeat(9000)}`;
    const detail = detailOf(describeBoundCall({ path: "/p", content: text }, on("drive", "create_file")));
    expect(detail).toContain(sha(text));
    expect(detail).not.toContain(sha(`${text}z`));
  });

  it("regnearkverdier (matrise): sha256 av kanonisk JSON, og flere enn 2000 celler gir ikke avvisning", () => {
    const values: JsonValue[][] = Array.from({ length: 300 }, (_, r) => Array.from({ length: 10 }, (_, c) => `r${r}c${c}`));
    const detail = detailOf(describeBoundCall({ spreadsheet_id: "abc", range: "A1:J300", values }, on("google_sheets", "update_range")));
    expect(detail).toContain("Innhold (values): ");
    expect(detail).toContain(sha(JSON.stringify(values)));
    expect(detail).toContain("Mål (spreadsheet_id): abc");
  });

  it("verdien under minstegrensen vises i sin helhet som vanlig tekst (ingen sammendrag), og et felt som passer vises som før", () => {
    const small = "z".repeat(BULK_DIGEST_MIN_CHARS - 1);
    expect(detailOf(describeBoundCall({ path: "/p", content: small }, on("dropbox", "upload_file")))).toContain(`content: ${small}`);
    const mid = "m".repeat(2500);
    const detail = detailOf(describeBoundCall({ path: "/p", content: mid }, on("dropbox", "upload_file")));
    expect(detail).toContain(`content: ${mid}`);
    expect(detail).not.toContain("sha256");
  });

  it("et kort registrert felt (under minstegrensen) omgås ikke: usynlige tegn bak de første 500 tegnene avvises fortsatt, for da vises hele feltet", () => {
    const bad = String.fromCodePoint(0x202e);
    const short = `${"a".repeat(800)}${bad}${"b".repeat(50)}`;
    expect(describeBoundCall({ path: "/p", content: short }, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "hidden_characters" });
  });

  it("et felt som IKKE er registrert for verktøyet får aldri sammendrag (en lang melding avvises alltid)", () => {
    const long = "x".repeat(BOUND_DETAIL_MAX_CHARS + 1000);
    expect(describeBoundCall({ channel: "#ops", message: long }, on("slack", "notify"))).toEqual({ ok: false, reason: "too_large_for_card" });
    expect(describeBoundCall({ to: "a@b.test", body: long }, on("email", "send"))).toEqual({ ok: false, reason: "too_large_for_card" });
    // samme nøkkel `content` på et verktøy der den ikke er registrert
    expect(describeBoundCall({ path: "/p", content: long }, on("slack", "notify"))).toEqual({ ok: false, reason: "too_large_for_card" });
    // registrert verktøy, men et ANNET stort felt
    expect(describeBoundCall({ path: "/p", content: "ok", note: long }, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "too_large_for_card" });
  });

  it("de øvrige feltene er like strenge: usynlige tegn i et annet felt og uvanlige tegn i mottaker gir fortsatt avvisning/merknad", () => {
    const bad = String.fromCodePoint(0x202e);
    expect(describeBoundCall({ path: `/p${bad}`, content }, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "hidden_characters" });
    const withNote = detailOf(describeBoundCall({ path: "/p", to: `a@${String.fromCodePoint(0x430)}.test`, content }, on("dropbox", "upload_file")));
    expect(withNote).toContain("⟦OBS: uvanlige tegn");
  });

  it("forhåndsvisningen kontrolleres: usynlige tegn i de første 500 tegnene gir avvisning, men ikke i resten (som ikke vises)", () => {
    const bad = String.fromCodePoint(0x202e);
    expect(describeBoundCall({ path: "/p", content: `ab${bad}${"x".repeat(5000)}` }, on("dropbox", "upload_file"))).toEqual({ ok: false, reason: "hidden_characters" });
    const tail = `${"x".repeat(BULK_DIGEST_PREVIEW_CHARS + 100)}${bad}${"y".repeat(5000)}`;
    expect(describeBoundCall({ path: "/p", content: tail }, on("dropbox", "upload_file")).ok).toBe(true);
  });

  it("hemmeligheter i de første 500 tegnene redigeres bort", () => {
    const fake = ["gh", "p_", "a".repeat(36)].join("");
    const detail = detailOf(describeBoundCall({ path: "/p", content: `token ${fake} ${"x".repeat(5000)}` }, on("dropbox", "upload_file")));
    expect(detail).not.toContain(fake);
  });

  it("ett registrert felt gir nøyaktig én sammendragslinje", () => {
    const detail = detailOf(describeBoundCall({ path: "/p", content: "a".repeat(BOUND_DETAIL_MAX_CHARS + 1000) }, on("dropbox", "upload_file")));
    expect(detail.match(/Innhold \(/g)).toHaveLength(1);
  });
});

describe("F9: det lagrede sammendraget (dashbordet)", () => {
  const call = { tool_id: "dropbox", action: "upload_file", parameters: { path: "/p", content: "q".repeat(20_000) } as Record<string, JsonValue> };

  it("standard: strengt (detail null, detail_denial satt)", () => {
    const s = summarizeCall(call, []) as Record<string, JsonValue>;
    expect(s["detail"]).toBeNull();
    expect(s["detail_denial"]).toBe("too_large_for_card");
  });

  it("med alternativet i en ren tur: detail har sammendragslinjen", () => {
    const s = summarizeCall(call, ["owner_action_tier"], undefined, { allowBulkDigest: true }) as Record<string, JsonValue>;
    expect(String(s["detail"])).toContain(sha(call.parameters["content"] as string));
  });

  it("med alternativet men en ubetrodd grunn: fortsatt strengt (dobbeltsjekket i lageret, ikke bare hos kalleren)", () => {
    const s = summarizeCall(call, ["owner_action_tier", "untrusted_output:email.read_inbox"], undefined, { allowBulkDigest: true }) as Record<string, JsonValue>;
    expect(s["detail"]).toBeNull();
    expect(s["detail_denial"]).toBe("too_large_for_card");
  });
});
