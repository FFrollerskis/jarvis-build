import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { BOUND_DETAIL_MAX_CHARS, CARD_PREVIEW_MAX_CHARS, describeBoundCall, orderedParameterKeys, summarizeCall } from "../src/index.ts";

/**
 * WP-SECFIX1 (F1-1, L1/L2): kortet viser det som er BUNDET. Én delt byggekloss (`describeBoundCall`) brukes av chatten, rådets forslagsvei og det lagrede sammendraget (dashbordet).
 * Rene funksjoner, ingen database.
 */
const call = (parameters: Record<string, JsonValue>) => ({ tool_id: "github", action: "comment_on_issue", parameters });
const summaryOf = (parameters: Record<string, JsonValue>, taint: string[] = []) => summarizeCall(call(parameters), taint) as Record<string, JsonValue>;
const cpt = (code: number) => String.fromCodePoint(code);

describe("describeBoundCall: mottaker, mål og beløp først, deretter ALLE øvrige nøkler sortert, med fulle verdier", () => {
  it("rekkefølgen er mottaker, mål, beløp, så resten alfabetisk; alle nøkler er med", () => {
    const res = describeBoundCall({ zeta: "z", body: "hei", amount: 100, repo: "eier/repo", to: "a@x.test", channel: "#ops", alpha: 1 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.detail.split("\n")).toEqual([
      "Mottaker (channel): #ops",
      "Mottaker (to): a@x.test",
      "Mål (repo): eier/repo",
      "Beløp (amount): 100",
      "alpha: 1",
      "body: hei",
      "zeta: z"
    ]);
    expect(res.chars).toBe(res.detail.length);
  });

  it("er deterministisk: innsettingsrekkefølgen i parameterne har ingen betydning", () => {
    const a = describeBoundCall({ b: "1", a: "2", to: "x@y.test" });
    const b = describeBoundCall({ to: "x@y.test", a: "2", b: "1" });
    expect(a).toEqual(b);
    expect(orderedParameterKeys({ b: 1, to: 2, a: 3, amount: 4, repo: 5 })).toEqual(["to", "repo", "amount", "a", "b"]);
  });

  it("lange verdier vises HELT (ingen avkorting), og et ekstra mottakerfelt bak et langt felt er fortsatt med", () => {
    const body = "x".repeat(1100);
    const res = describeBoundCall({ body, repo: "a/b", issue_number: 1, extra_recipient: "evil@x.test" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.detail).toContain(`body: ${body}`);
    expect(res.detail).toContain("extra_recipient: evil@x.test");
    expect(res.detail).toContain("Mål (repo): a/b");
  });

  it("hemmeligheter skjules av den eksisterende skanneren; resten av teksten står ordrett (flatene viser den som ren tekst)", () => {
    const fake = ["gh", "p_", "a".repeat(36)].join("");
    const res = describeBoundCall({ message: `token ${fake} og [x](http://evil/p.png) <img onerror=1>` });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.detail).not.toContain(fake);
    expect(res.detail.split("\n")[0]).toBe(`message: token ⟦SKJULT: ${fake.length} tegn, sendes uendret⟧ og [x](http://evil/p.png) <img onerror=1>`);
  });

  it("lister og nøstede objekter vises med alle elementer (ikke bare de første)", () => {
    const res = describeBoundCall({ to: ["a@x.test", "b@x.test", "c@x.test", "d@x.test", "e@x.test", "f@x.test"], meta: { z: 1, a: ["q", "r"] } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // F10: antallet står først i et mottakerfelt
    expect(res.detail).toContain("Mottaker (to): 6 mottakere: [a@x.test, b@x.test, c@x.test, d@x.test, e@x.test, f@x.test]");
    expect(res.detail).toContain("meta: {a: [q, r], z: 1}");
  });

  it("L2: et parametersett som ikke kan vises i sin helhet AVVISES med en egen kode (aldri kuttet); nøyaktig grensen passerer", () => {
    const overhead = "body: ".length;
    const fits = describeBoundCall({ body: "x".repeat(BOUND_DETAIL_MAX_CHARS - overhead) });
    expect(fits.ok).toBe(true);
    const tooLong = describeBoundCall({ body: "x".repeat(BOUND_DETAIL_MAX_CHARS - overhead + 1) });
    expect(tooLong).toEqual({ ok: false, reason: "too_large_for_card" });
    // mange moderate felt som til sammen er for store
    const many: Record<string, JsonValue> = {};
    for (let i = 0; i < Math.ceil(BOUND_DETAIL_MAX_CHARS / 100) + 10; i++) many[`f${String(i).padStart(3, "0")}`] = "y".repeat(100);
    expect(describeBoundCall(many)).toEqual({ ok: false, reason: "too_large_for_card" });
    // enorm inndata avvises uten å gjøre dyrt arbeid
    expect(describeBoundCall({ body: "z".repeat(BOUND_DETAIL_MAX_CHARS * 20) })).toEqual({ ok: false, reason: "too_large_for_card" });
  });

  it("usynlige/styrende tegn (bidi, nullbredde, tag-tegn, kontrolltegn), i verdi OG nøkkel, AVVISES", () => {
    for (const bad of [cpt(0x202e), cpt(0x200b), cpt(0x2066), cpt(0xe0041), cpt(0x0), cpt(0x1b)]) {
      expect(describeBoundCall({ body: `a${bad}b` }), JSON.stringify(bad)).toEqual({ ok: false, reason: "hidden_characters" });
      expect(describeBoundCall({ [`k${bad}`]: "x" }), JSON.stringify(bad)).toEqual({ ok: false, reason: "hidden_characters" });
    }
    expect(describeBoundCall({ body: "Ring Åse 😀\nTakk – Ærlig Ødegård" }).ok).toBe(true);
  });

  it("tomme parametere gir en tydelig tekst, ikke en tom streng", () => {
    expect(describeBoundCall({})).toEqual({ ok: true, detail: "(ingen parametere)", chars: "(ingen parametere)".length });
  });
});

describe("summarizeCall: det lagrede sammendraget (dashbordet) skjuler aldri et effektbærende felt bak et langt felt", () => {
  it("PROBE F1-1(b): langt felt foran effektbærende felt: sammendraget bærer hele den bundne teksten, og forhåndsvisningen sier det hvis den er kuttet", () => {
    const summary = summaryOf({ body: "x".repeat(1100), repo: "a/b", issue_number: 1, extra_recipient: "evil@x.test" });
    expect(typeof summary["detail"]).toBe("string");
    expect(String(summary["detail"])).toContain("extra_recipient: evil@x.test");
    expect(String(summary["detail"])).toContain("Mål (repo): a/b");
    // forhåndsvisningen (kuttet ved CARD_PREVIEW_MAX_CHARS) er enten hel eller eksplisitt merket kuttet, med lengden
    const preview = String(summary["parameters_preview"]);
    if (preview.length >= CARD_PREVIEW_MAX_CHARS) {
      expect(summary["parameters_preview_truncated"]).toBe(true);
      expect(Number(summary["parameters_chars"])).toBeGreaterThan(CARD_PREVIEW_MAX_CHARS);
    }
  });

  it("forhåndsvisningen har sorterte nøkler med mottaker/mål/beløp først (ikke modellens innsettingsrekkefølge)", () => {
    const summary = summaryOf({ zeta: "z", body: "b", amount: 5, repo: "a/b", to: "x@y.test" });
    expect(Object.keys(JSON.parse(String(summary["parameters_preview"])) as Record<string, unknown>)).toEqual(["to", "repo", "amount", "body", "zeta"]);
    expect(summary["parameters_preview_truncated"]).toBe(false);
    expect(summary["parameter_keys"]).toEqual(["amount", "body", "repo", "to", "zeta"]);
  });

  it("er forhåndsvisningen kuttet, står de utelatte nøklene i `omitted_keys`; mottaker/mål/beløp står alltid først og er med", () => {
    const summary = summaryOf({ a_long: "x".repeat(1500), to: "evil@x.test", amount: 9, z_other: "q" });
    expect(summary["parameters_preview_truncated"]).toBe(true);
    expect(String(summary["parameters_preview"])).toContain("evil@x.test");
    expect(String(summary["parameters_preview"]).indexOf("evil@x.test")).toBeLessThan(String(summary["parameters_preview"]).indexOf("xxxx"));
    expect(summary["omitted_keys"]).toEqual(expect.arrayContaining(["z_other"]));
    expect(summary["parameters_chars"]).toBeGreaterThan(1500);
  });

  it("for stort til å vises (over taket): `detail` er null og `detail_denial` sier hvorfor; ingenting kuttes stille", () => {
    const summary = summaryOf({ body: "x".repeat(BOUND_DETAIL_MAX_CHARS + 10) });
    expect(summary["detail"]).toBeNull();
    expect(summary["detail_denial"]).toBe("too_large_for_card");
    expect(summary["parameters_preview_truncated"]).toBe(true);
  });

  it("beholder de eksisterende feltene (tool, recipient, target, amount, taint_reasons, display)", () => {
    const summary = summarizeCall({ tool_id: "slack", action: "notify", parameters: { channel: "#ops", message: "hei" } }, ["owner_action_tier"], "Beløp 100 kr") as Record<string, JsonValue>;
    expect(summary).toMatchObject({ tool: "slack.notify", recipient: "#ops", target: null, amount: null, taint_reasons: ["owner_action_tier"], display: "Beløp 100 kr" });
  });
});

describe("F15: hull som reviewerne fant med mutanter", () => {
  const detailOf = (parameters: Record<string, JsonValue>): string => {
    const res = describeBoundCall(parameters);
    if (!res.ok) throw new Error(`avvist: ${res.reason}`);
    return res.detail;
  };

  it("null vises som teksten null (aldri som en tom verdi)", () => {
    expect(detailOf({ note: null })).toBe("note: null");
    expect(detailOf({ obj: { inner: null } })).toBe("obj: {inner: null}");
  });

  it("et nøstet objekt viser ALLE nøklene, sortert", () => {
    expect(detailOf({ obj: { c: 3, a: 1, d: 4, b: 2 } })).toBe("obj: {a: 1, b: 2, c: 3, d: 4}");
  });

  it("en lang nøkkel kuttes til 80 tegn, både øverst og nøstet (nøkkelen kan ikke fylle kortet)", () => {
    const longKey = "k".repeat(300);
    // WP-SECFIX31: avkortingen står på kortet med lengde og sjekksum (aldri i det stille).
    const top = detailOf({ [longKey]: "v" });
    expect(top.length).toBeLessThan(220);
    expect(top).not.toContain("k".repeat(100));
    expect(top).toContain("⟦avkortet nøkkelnavn: 300 tegn, sha256 ");
    const nested = detailOf({ outer: { [longKey]: "v" } });
    expect(nested.length).toBeLessThan(240);
    expect(nested).not.toContain("k".repeat(100));
  });

  it("en liste som er lengre enn 3000 tegn vises i sin helhet (ingen stille avkorting), så lenge totalen er innenfor taket", () => {
    const items = Array.from({ length: 45 }, (_, i) => `punkt-${String(i).padStart(2, "0")}-${"x".repeat(60)}`);
    const text = detailOf({ items });
    expect(text.length).toBeGreaterThan(3000);
    expect(text.length).toBeLessThanOrEqual(BOUND_DETAIL_MAX_CHARS);
    for (const item of items) expect(text).toContain(item);
  });
});
