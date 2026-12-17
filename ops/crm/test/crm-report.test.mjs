import * as realFs from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CATEGORIES, DECISIONS, REASON_CODES, REPO_ROOT, RISKS, ToolError, canonicalJson } from "../crm-common.mjs";
import { evaluateGate } from "../crm-import-gate.mjs";
import { MAPPING_FILE, MAPPING_SCHEMA_VERSION, MappingError, REPORT_FILE, USAGE, applyMapping, assertMappingFreeOfSecrets, emptyEntry, escapeMd, initialMapping, loadComponentIds, main, renderReport, unescapeMd } from "../crm-report.mjs";
import { captureIo, deepCopy, getScanner, githubToken, inventoryOf, link, makeWorkspace, miniCrm, plantedSecrets, pseudo, readAllText, reseal, snapshot, tableWith, tablesOf, writeTree } from "./helpers.mjs";

/**
 * WP-JX4a (JX4-04): rapportmalen. Verktøyet forhåndsutfyller alt som `undecided`; mapping.json er lukket; all tekst fra inventaret og mappingen kommer ut escapet og skannet; Business Graph-feltene står TOMME (JX4b).
 */
const spaces = [];
const ws = (label) => {
  const w = makeWorkspace(label);
  spaces.push(w);
  return w;
};
afterAll(() => {
  for (const w of spaces) w.cleanup();
});

const BS = String.fromCharCode(92);
const REGISTRY = loadComponentIds();
const MARK = "zz-hostile-marker-77";

// ---- en liten modell av hva en CommonMark-leser gjør med escapet tekst
const isAsciiPunct = (c) => (c >= 0x21 && c <= 0x2f) || (c >= 0x3a && c <= 0x40) || (c >= 0x5b && c <= 0x60) || (c >= 0x7b && c <= 0x7e);
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
const BREAKS = /[\r\n\p{Zl}\p{Zp}]/u;
const BREAKS_ALL = /[\r\n\p{Zl}\p{Zp}]/gu;
/** Leser escapet tekst slik en Markdown-leser gjør: entiteter og omvendt-skråstrek-escapes blir tegnet selv; rå tegnsetting, rå ampersand eller et rått linjeskift er en FEIL (da kunne teksten ha blitt tolket som Markdown eller HTML). */
function readEscaped(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === BS) {
      const next = text[i + 1];
      if (next === undefined || !isAsciiPunct(next.charCodeAt(0))) throw new Error("ugyldig escape");
      out += next;
      i += 2;
    } else if (ch === "&") {
      const m = /^&(amp|lt|gt|quot|#39);/.exec(text.slice(i, i + 6));
      if (m === null) throw new Error("rå ampersand");
      out += ENT[m[1]];
      i += m[0].length;
    } else if (isAsciiPunct(ch.charCodeAt(0))) {
      throw new Error("rå tegnsetting");
    } else if (BREAKS.test(ch)) {
      throw new Error("rått linjeskift");
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}
const flatten = (s) => s.replace(BREAKS_ALL, " ");

// ---- inventar og mapping
let miniInv;
beforeAll(async () => {
  const w = ws("report-base");
  writeTree(w.src, miniCrm());
  miniInv = await inventoryOf(w.src);
});
const goodEntry = (over = {}) => ({ decision: "reuse", target_component: "ua.business", reason_code: "domain_logic_reusable", risk: "low", note: "", owner_approval: "godkjent av eieren", ...over });
const mappingFor = (inv, modules) => ({ schema_version: MAPPING_SCHEMA_VERSION, inventory_content_hash: inv.content_hash, modules });
const render = async (inv, raw = null, options = {}) => {
  const rows = applyMapping(inv, raw, REGISTRY);
  const verdict = evaluateGate(inv, options);
  return { rows, verdict, text: renderReport({ inventory: inv, rows, verdict, scanner: await getScanner(), mappingGiven: raw !== null }) };
};
const run = async (argv, deps = {}) => {
  const cap = captureIo();
  const code = await main(argv, cap.io, deps);
  return { code, out: cap.out(), err: cap.err() };
};
/** Skriver inventaret og (valgfritt) en mapping som filer og gir stiene. */
function stage(label, files, mapping) {
  const w = ws(label);
  writeTree(w.src, files);
  return {
    w,
    async prepare(limits = {}) {
      const inv = await inventoryOf(w.src, limits);
      const invFile = join(w.base, "inventory.json");
      realFs.writeFileSync(invFile, canonicalJson(inv));
      let mapFile = null;
      if (mapping !== undefined) {
        mapFile = join(w.base, "mapping-in.json");
        realFs.writeFileSync(mapFile, JSON.stringify(typeof mapping === "function" ? mapping(inv) : mapping));
      }
      return { inv, invFile, mapFile };
    }
  };
}

describe("escapeMd", () => {
  it("entiteter for & < > \" ' og omvendt skråstrek foran all annen ASCII-tegnsetting", () => {
    expect(escapeMd("<b>&")).toBe("&lt;b&gt;&amp;");
    expect(escapeMd(`'"`)).toBe("&#39;&quot;");
    expect(escapeMd("[x](y)")).toBe(String.raw`\[x\]\(y\)`);
    expect(escapeMd("a|b")).toBe(String.raw`a\|b`);
    expect(escapeMd(BS)).toBe(BS + BS);
    expect(escapeMd("snake_case-name.v1")).toBe(String.raw`snake\_case\-name\.v1`);
  });

  it("bokstaver, sifre, norske tegn og andre skrifter står urørt; linjeskift blir mellomrom", () => {
    expect(escapeMd("Blåbærsyltetøy 2024 日本")).toBe("Blåbærsyltetøy 2024 日本");
    expect(escapeMd(String.fromCodePoint(0x1f600))).toBe(String.fromCodePoint(0x1f600));
    expect(escapeMd(["a", "b"].join("\n"))).toBe("a b");
    expect(escapeMd(["a", "b"].join("\r\n"))).toBe("a  b");
    expect(escapeMd(["a", "b"].join(String.fromCodePoint(0x2028)))).toBe("a b");
    expect(escapeMd(["a", "b"].join(String.fromCodePoint(0x2029)))).toBe("a b");
  });

  it("injeksjonslaster blir ren tekst: den som leser det escapede får tilbake nøyaktig det som ble skrevet, uten at noe kunne tolkes som Markdown eller HTML", () => {
    const PAYLOADS = [
      "[klikk](javascript:alert(1))",
      "![bilde](http://h.example/i.png)",
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "<!-- kommentar -->",
      "| a | b |\n| --- | --- |",
      ["tekst", "# Overskrift", "- punkt", "1. nummer", "> sitat"].join("\n"),
      "```kode```",
      "~~~\nkode\n~~~",
      "*fet* **fet** _kursiv_ ~~strek~~",
      "&amp; &lt;b&gt; &#60; &#x3c;",
      "[ref]: http://h.example",
      "<http://h.example>",
      "***",
      "\\*ikke fet\\*",
      "tekst  \nlinjeskift",
      "a\r\nb\rc"
    ];
    for (const payload of PAYLOADS) {
      const out = escapeMd(payload);
      expect(readEscaped(out), payload).toBe(flatten(payload));
      expect(out).not.toContain("<");
      expect(out).not.toContain(">");
    }
  });

  it("tilfeldige strenger: rundtur gjennom modellen gir alltid den opprinnelige teksten, og ingen rå tegnsetting overlever", () => {
    const alphabet = [...Array.from({ length: 0x5f }, (_, i) => String.fromCharCode(0x20 + i)), "\n", "\r", "\t", "å", "ø", "日", String.fromCodePoint(0x202e), String.fromCodePoint(0x200b), String.fromCodePoint(0xa0), String.fromCodePoint(0x2028), String.fromCodePoint(0x1f600)];
    let x = 12345;
    const next = () => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return x >>> 8;
    };
    for (let n = 0; n < 1500; n += 1) {
      const len = next() % 41;
      let s = "";
      for (let i = 0; i < len; i += 1) s += alphabet[next() % alphabet.length];
      expect(readEscaped(escapeMd(s))).toBe(flatten(s));
    }
  });

  it("modellen selv fanger det den skal: rå tegnsetting, rå ampersand og rå linjeskift er feil", () => {
    expect(() => readEscaped("a|b")).toThrow("rå tegnsetting");
    expect(() => readEscaped("a&b")).toThrow("rå ampersand");
    expect(() => readEscaped("a\nb")).toThrow("rått linjeskift");
    expect(() => readEscaped(`a${BS}`)).toThrow("ugyldig escape");
    expect(() => readEscaped(`a${BS}b`)).toThrow("ugyldig escape");
  });
});

describe("loadComponentIds: registeret målkomponenten må finnes i", () => {
  it("det ekte registeret har komponentene en avgjørelse peker på", () => {
    expect(REGISTRY.size).toBeGreaterThan(60);
    for (const id of ["ua.business", "ua.comms", "jx.crm-calls"]) expect(REGISTRY.has(id)).toBe(true);
    expect(REGISTRY.has("vendor.crm")).toBe(false);
  });

  it("en kopi av strukturen: kun .json-filer med component_id telles", () => {
    const w = ws("components");
    const root = join(w.base, "fake-repo");
    writeTree(root, { "config/program/components/a.json": JSON.stringify({ component_id: "x.a" }), "config/program/components/b.json": JSON.stringify({ component_id: "x.b" }), "config/program/components/readme.txt": "ignorert\n" });
    expect([...loadComponentIds(root)].sort()).toEqual(["x.a", "x.b"]);
  });

  it("lukket feil når registeret mangler, er tomt eller har en ugyldig fil", () => {
    const w = ws("components-bad");
    const cases = {
      missing: {},
      empty: { "config/program/components/readme.txt": "x\n" },
      notjson: { "config/program/components/a.json": "{ not json" },
      noid: { "config/program/components/a.json": JSON.stringify({ title: "x" }) },
      emptyid: { "config/program/components/a.json": JSON.stringify({ component_id: "" }) },
      nullbody: { "config/program/components/a.json": "null" },
      numid: { "config/program/components/a.json": JSON.stringify({ component_id: 5 }) }
    };
    for (const [name, files] of Object.entries(cases)) {
      const root = join(w.base, name);
      realFs.mkdirSync(root, { recursive: true });
      writeTree(root, files);
      let err;
      try {
        loadComponentIds(root);
      } catch (e) {
        err = e;
      }
      expect(err, name).toBeInstanceOf(ToolError);
      expect(err.code).toBe("components_unreadable");
      expect(err.exitCode).toBe(2);
    }
  });
});

describe("initialMapping: alt undecided, bundet til inventaret", () => {
  it("ett undecided-innslag per modul uten målkomponent, årsak, risiko, notat eller godkjenning", () => {
    const m = initialMapping(miniInv);
    expect(m.schema_version).toBe(MAPPING_SCHEMA_VERSION);
    expect(m.inventory_content_hash).toBe(miniInv.content_hash);
    expect(Object.keys(m.modules)).toEqual(miniInv.modules.map((x) => x.id));
    for (const e of Object.values(m.modules)) expect(e).toEqual({ decision: "undecided", target_component: null, reason_code: null, risk: null, note: "", owner_approval: "" });
    expect(emptyEntry()).toEqual(m.modules["."]);
    expect(emptyEntry()).not.toBe(emptyEntry());
  });

  it("det tomme skjelettet er en gyldig mapping, og et ugyldig inventar gir en lukket feil", () => {
    const rows = applyMapping(miniInv, deepCopy(initialMapping(miniInv)), REGISTRY);
    expect(rows.every((r) => r.decision === "undecided" && r.prefilled === false)).toBe(true);
    const bad = deepCopy(miniInv);
    bad.totals.files += 1;
    expect(() => initialMapping(bad)).toThrow(ToolError);
  });

  it("modul-id-er som heter som objektegenskaper (__proto__, constructor ...) overlever skjelettet, JSON og påføringen", async () => {
    const w = ws("proto");
    writeTree(w.src, {
      "__proto__/package.json": JSON.stringify({ name: "p", license: "MIT" }),
      "constructor/package.json": JSON.stringify({ name: "c", license: "MIT" }),
      "toString/package.json": JSON.stringify({ name: "t", license: "MIT" }),
      "hasOwnProperty/package.json": JSON.stringify({ name: "h", license: "MIT" })
    });
    const inv = await inventoryOf(w.src);
    expect(inv.modules.map((m) => m.id).sort()).toEqual(["__proto__", "constructor", "hasOwnProperty", "toString"]);
    const text = canonicalJson(initialMapping(inv));
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed.modules).sort()).toEqual(["__proto__", "constructor", "hasOwnProperty", "toString"]);
    parsed.modules.constructor.decision = "reject";
    parsed.modules.constructor.reason_code = "out_of_scope";
    parsed.modules.constructor.owner_approval = "godkjent av eieren";
    const rows = applyMapping(inv, parsed, REGISTRY);
    expect(rows.find((r) => r.id === "constructor")).toMatchObject({ decision: "reject", reason_code: "out_of_scope", prefilled: false });
    expect(rows.filter((r) => r.decision === "undecided")).toHaveLength(3);
    expect(Object.keys(Object.prototype)).toEqual([]);
  });
});

describe("applyMapping: den håndutfylte mappingen", () => {
  it("uten mapping (null) er alle moduler undecided og forhåndsutfylt, i inventarets rekkefølge", () => {
    const rows = applyMapping(miniInv, null, REGISTRY);
    expect(rows.map((r) => r.id)).toEqual(miniInv.modules.map((m) => m.id));
    for (const r of rows) expect(r).toEqual({ id: r.id, ...emptyEntry(), prefilled: true });
  });

  it("gyldige avgjørelser påføres; moduler som ikke står i mappingen forblir undecided og forhåndsutfylt", () => {
    const raw = mappingFor(miniInv, {
      ".": goodEntry({ decision: "extract", target_component: "ua.comms", reason_code: "api_contract_reusable", risk: "medium", note: "kun kontrakten", owner_approval: "godkjent av eieren" }),
      reports: goodEntry({ decision: "reject", target_component: null, reason_code: "licence_unclear", risk: null, note: "" })
    });
    const before = JSON.stringify(raw);
    const rows = applyMapping(miniInv, raw, REGISTRY);
    expect(JSON.stringify(raw)).toBe(before);
    expect(rows[0]).toEqual({ id: ".", decision: "extract", target_component: "ua.comms", reason_code: "api_contract_reusable", risk: "medium", note: "kun kontrakten", owner_approval: "godkjent av eieren", prefilled: false });
    expect(rows[1]).toMatchObject({ id: "reports", decision: "reject", target_component: null, reason_code: "licence_unclear", prefilled: false });
    const partial = applyMapping(miniInv, mappingFor(miniInv, { reports: goodEntry({ decision: "rewrite", target_component: "jx.crm-calls" }) }), REGISTRY);
    expect(partial.map((r) => [r.id, r.decision, r.prefilled])).toEqual([[".", "undecided", true], ["reports", "rewrite", false]]);
  });

  it("alle fire avgjørelser med mål (reuse, extract, rewrite) og reject og undecided godtas med riktige felt; risiko og årsak kan stå på undecided", () => {
    for (const decision of ["reuse", "extract", "rewrite"]) expect(applyMapping(miniInv, mappingFor(miniInv, { ".": goodEntry({ decision }) }), REGISTRY)[0].decision).toBe(decision);
    expect(applyMapping(miniInv, mappingFor(miniInv, { ".": goodEntry({ decision: "reject", target_component: null, risk: "high" }) }), REGISTRY)[0].risk).toBe("high");
    expect(applyMapping(miniInv, mappingFor(miniInv, { ".": goodEntry({ decision: "undecided", target_component: null, reason_code: "needs_owner_input", risk: "medium" }) }), REGISTRY)[0].reason_code).toBe("needs_owner_input");
    expect(DECISIONS).toEqual(["reuse", "extract", "rewrite", "reject", "undecided"]);
    for (const code of REASON_CODES) expect(applyMapping(miniInv, mappingFor(miniInv, { ".": goodEntry({ reason_code: code }) }), REGISTRY)[0].reason_code).toBe(code);
    for (const risk of RISKS) expect(applyMapping(miniInv, mappingFor(miniInv, { ".": goodEntry({ risk }) }), REGISTRY)[0].risk).toBe(risk);
  });

  const REJECTED = [
    ["ukjent målkomponent", goodEntry({ target_component: `vendor.${MARK}` }), ".target_component"],
    ["målkomponent med annen skrivemåte", goodEntry({ target_component: "UA.BUSINESS" }), ".target_component"],
    ["målkomponent med blank", goodEntry({ target_component: " ua.business" }), ".target_component"],
    ["målkomponent er et tall", goodEntry({ target_component: 5 }), ".target_component"],
    ["reuse uten målkomponent", goodEntry({ target_component: null }), ".target_component"],
    ["avgjørelse utenfor listen", goodEntry({ decision: `approve-${MARK}` }), ".decision"],
    ["avgjørelse med store bokstaver", goodEntry({ decision: "REUSE" }), ".decision"],
    ["avgjørelse tom", goodEntry({ decision: "" }), ".decision"],
    ["avgjørelse null", goodEntry({ decision: null }), ".decision"],
    ["avgjørelse et tall", goodEntry({ decision: 1 }), ".decision"],
    ["avgjørelse en liste", goodEntry({ decision: ["reuse"] }), ".decision"],
    ["avgjørelse et objekt", goodEntry({ decision: { x: 1 } }), ".decision"],
    ["årsakskode utenfor listen", goodEntry({ reason_code: `because-${MARK}` }), ".reason_code"],
    ["årsakskode med store bokstaver", goodEntry({ reason_code: "DOMAIN_LOGIC_REUSABLE" }), ".reason_code"],
    ["årsakskode et tall", goodEntry({ reason_code: 7 }), ".reason_code"],
    ["reuse uten årsakskode", goodEntry({ reason_code: null }), ".reason_code"],
    ["reject uten årsakskode", goodEntry({ decision: "reject", target_component: null, reason_code: null }), ".reason_code"],
    ["risiko utenfor listen", goodEntry({ risk: `critical-${MARK}` }), ".risk"],
    ["risiko med store bokstaver", goodEntry({ risk: "LOW" }), ".risk"],
    ["risiko et tall", goodEntry({ risk: 1 }), ".risk"],
    ["reuse uten risiko", goodEntry({ risk: null }), ".risk"],
    ["extract uten risiko", goodEntry({ decision: "extract", risk: null }), ".risk"],
    ["rewrite uten årsakskode", goodEntry({ decision: "rewrite", reason_code: null }), ".reason_code"],
    ["målkomponent på reject", goodEntry({ decision: "reject", reason_code: "out_of_scope" }), ".target_component"],
    ["målkomponent på undecided", goodEntry({ decision: "undecided" }), ".target_component"],
    ["notat for langt", goodEntry({ note: "x".repeat(501) }), ".note"],
    ["notat et tall", goodEntry({ note: 5 }), ".note"],
    ["notat null", goodEntry({ note: null }), ".note"],
    ["notat en liste", goodEntry({ note: ["x"] }), ".note"],
    ["eiergodkjenning for lang", goodEntry({ owner_approval: "x".repeat(201) }), ".owner_approval"],
    ["eiergodkjenning null", goodEntry({ owner_approval: null }), ".owner_approval"],
    ["eiergodkjenning en bool", goodEntry({ owner_approval: true }), ".owner_approval"],
    ["ekstra felt", { ...goodEntry(), [MARK]: "x" }, "feil sett av felt"],
    ["ekstra felt for Business Graph", { ...goodEntry(), business_graph_field: "x" }, "feil sett av felt"],
    ["ekstra felt __proto__", JSON.parse(`{"decision":"reuse","target_component":"ua.business","reason_code":"domain_logic_reusable","risk":"low","note":"","owner_approval":"","__proto__":{"x":1}}`), "feil sett av felt"],
    ["manglende felt", (() => { const e = goodEntry(); delete e.note; return e; })(), "feil sett av felt"],
    ["oppføring er null", null, "forventet et objekt"],
    ["oppføring er en liste", [goodEntry()], "forventet et objekt"],
    ["oppføring er tekst", MARK, "forventet et objekt"],
    ["oppføring er et tall", 42, "forventet et objekt"]
  ];
  it.each(REJECTED)("avvises: %s", (_name, entry, fragment) => {
    let err;
    try {
      applyMapping(miniInv, mappingFor(miniInv, { ".": entry }), REGISTRY);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MappingError);
    expect(err).toBeInstanceOf(ToolError);
    expect(err).toMatchObject({ code: "mapping_invalid", exitCode: 2 });
    expect(err.message).toContain("mapping.modules nr. 1");
    expect(err.message).toContain(fragment);
    expect(err.message).not.toContain(MARK);
  });

  const JSON_REJECTED = [
    ["uten modules", (m) => { delete m.modules; }],
    ["ekstra toppnivåfelt", (m) => { m[MARK] = 1; }],
    ["uten skjemaversjon", (m) => { delete m.schema_version; }],
    ["feil skjemaversjon", (m) => { m.schema_version = "2.0.0"; }],
    ["skjemaversjon er et tall", (m) => { m.schema_version = 1; }],
    ["hash fra et annet inventar", (m) => { m.inventory_content_hash = `sha256:${"0".repeat(64)}`; }],
    ["hash mangler", (m) => { m.inventory_content_hash = null; }],
    ["modules er en liste", (m) => { m.modules = []; }],
    ["modules er null", (m) => { m.modules = null; }],
    ["modules er tekst", (m) => { m.modules = MARK; }],
    ["ukjent modul", (m) => { m.modules = { [`${MARK}/x`]: emptyEntry() }; }],
    ["ukjent modul som ligner på en kjent", (m) => { m.modules = { "reports/": emptyEntry() }; }],
    ["modul med annen skrivemåte", (m) => { m.modules = { Reports: emptyEntry() }; }]
  ];
  it.each(JSON_REJECTED)("toppnivå avvises: %s", (_name, mutate) => {
    const raw = mappingFor(miniInv, { ".": emptyEntry() });
    mutate(raw);
    let err;
    try {
      applyMapping(miniInv, raw, REGISTRY);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MappingError);
    expect(err.exitCode).toBe(2);
    expect(err.message).not.toContain(MARK);
    expect(err.message.startsWith("mapping")).toBe(true);
  });

  it("grensene er inklusive: notat på 500 og eiergodkjenning på 200 tegn godtas, ett tegn til avvises", () => {
    const ok = applyMapping(miniInv, mappingFor(miniInv, { ".": goodEntry({ note: "n".repeat(500), owner_approval: "a".repeat(200) }) }), REGISTRY);
    expect(ok[0].note).toHaveLength(500);
    expect(ok[0].owner_approval).toHaveLength(200);
    for (const over of [{ note: "n".repeat(501) }, { owner_approval: "a".repeat(201) }]) {
      expect(() => applyMapping(miniInv, mappingFor(miniInv, { ".": goodEntry(over) }), REGISTRY)).toThrow(MappingError);
    }
  });

  it("en målkomponent av feil type gir en melding om typen (for hver avgjørelse), ikke bare om registeret", () => {
    for (const bad of [5, 0, true, {}, ["ua.business"]]) {
      for (const decision of ["reuse", "reject", "undecided"]) {
        const entry = goodEntry({ decision, target_component: bad, reason_code: decision === "undecided" ? null : "out_of_scope", risk: decision === "reuse" ? "low" : null });
        let err;
        try {
          applyMapping(miniInv, mappingFor(miniInv, { ".": entry }), REGISTRY);
        } catch (e) {
          err = e;
        }
        expect(err, `${decision} ${JSON.stringify(bad)}`).toBeInstanceOf(MappingError);
        expect(err.message).toContain("må være tekst eller null");
      }
    }
  });

  it("nøkler som heter som objektegenskaper avvises som ukjente moduler (JSON.parse gir egne egenskaper), uten å forurense noe", () => {
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      const text = `{"schema_version":"${MAPPING_SCHEMA_VERSION}","inventory_content_hash":"${miniInv.content_hash}","modules":{${JSON.stringify(key)}:${JSON.stringify(emptyEntry())}}}`;
      expect(() => applyMapping(miniInv, JSON.parse(text), REGISTRY), key).toThrow(MappingError);
    }
    expect(Object.keys(Object.prototype)).toEqual([]);
    expect({}.decision).toBeUndefined();
  });

  it("ikke-objekter som hele mappingen avvises; et ugyldig inventar kaster før mappingen leses", () => {
    for (const raw of [[], "x", 5, true]) expect(() => applyMapping(miniInv, raw, REGISTRY)).toThrow(MappingError);
    const bad = deepCopy(miniInv);
    bad.categories.source += 1;
    expect(() => applyMapping(bad, null, REGISTRY)).toThrow(ToolError);
  });
});

describe("renderReport: innhold", () => {
  it("de sju seksjonene står i rekkefølge, og rapporten sier at verktøyet ikke avgjør noe", async () => {
    const { text } = await render(miniInv);
    const heads = ["# CRM-inventar: rapport (JX4a)", "## 1. Tellinger", "## 2. Moduler og avgjørelser", "## 3. Tabell- og API-kandidater", "## 4. Lisenser", "## 5. Hemmelighetsfunn", "## 6. Importgate", "## 7. Ikke analysert"];
    const lines = text.split("\n");
    const at = heads.map((h) => lines.indexOf(h));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(new Set(at).size).toBe(heads.length);
    expect(text).toContain("avgjør ingenting");
    expect(text).toContain("Ingenting er importert, kopiert eller flettet");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
  });

  it("tellingene er inventarets egne tall, kategoritabellen har alle kategorier i fast rekkefølge, og modulene står med fil- og språktall", async () => {
    const { text } = await render(miniInv);
    const counts = new Map(tableWith(text, "Mål").rows.map(([k, v]) => [k, v]));
    expect(counts.get("Filer")).toBe(String(miniInv.totals.files));
    expect(counts.get("Moduler")).toBe(String(miniInv.modules.length));
    expect(counts.get("Byte (sum av filstørrelser)")).toBe(String(miniInv.totals.bytes));
    expect(counts.get("Hemmelighetsfunn (kun sti, linje og type)")).toBe("0");
    const cats = tableWith(text, "Kategori").rows;
    expect(cats.map((r) => r[0])).toEqual(CATEGORIES.map((c) => escapeMd(c)));
    expect(cats.map((r) => Number(r[1]))).toEqual(CATEGORIES.map((c) => miniInv.categories[c]));
    expect(cats.reduce((s, r) => s + Number(r[1]), 0)).toBe(miniInv.totals.files);
    const mods = tableWith(text, "Modul").rows;
    expect(mods.map((r) => r[0])).toEqual([`${escapeMd(".")} (kilderoten)`, "reports"]);
    expect(mods[0][1]).toBe(String(miniInv.modules[0].files));
    expect(mods[1][2]).toContain("python");
    expect(mods[1][3]).toContain("flask");
  });

  it("tellingen viser hvor mange filer som har per-fil-hash tilbakeholdt (små filer, datadumper og funn), og teksten om binære filer lover ikke en hash for alle (fiksrunde 1, F2)", async () => {
    const label = "Filer der per-fil-hash er tilbakeholdt (små filer, datadumper, funn)";
    const all = await render(miniInv);
    expect(new Map(tableWith(all.text, "Mål").rows).get(label)).toBe(String(miniInv.files.length));
    const body = "lorem ipsum dolor sit amet\n".repeat(200);
    const w = ws("report-f2");
    writeTree(w.src, { "docs/big.md": body, "docs/small.md": "x\n", "export/contacts.csv": body, "src/big.js": body });
    const inv = await inventoryOf(w.src);
    expect(inv.files.filter((f) => f.sha256 !== null).map((f) => f.path)).toEqual(["docs/big.md", "src/big.js"]);
    const { text } = await render(inv);
    expect(new Map(tableWith(text, "Mål").rows).get(label)).toBe("2");
    expect(text).not.toMatch(/størrelse, hash og magiske bytes/);
    expect(text).toContain("tilbakeholdt");
  });

  it("uten mapping står alle moduler som undecided og det sies; med mapping er avgjørelsene og tellingene riktige", async () => {
    const none = await render(miniInv);
    expect(none.text).toContain("mapping.json ble ikke oppgitt: alle moduler står som undecided");
    expect(none.text).toContain("forhåndsutfylt som undecided: 2 av 2");
    expect(none.text).toContain("reuse 0, extract 0, rewrite 0, reject 0, undecided 2");
    const raw = mappingFor(miniInv, { ".": goodEntry({ note: "bruk kontrakten" }), reports: goodEntry({ decision: "reject", target_component: null, reason_code: "licence_unclear", risk: null, owner_approval: "godkjent av eier" }) });
    const { text } = await render(miniInv, raw);
    expect(text).not.toContain("mapping.json ble ikke oppgitt");
    expect(text).toContain("forhåndsutfylt som undecided: 0 av 2");
    expect(text).toContain("reuse 1, extract 0, rewrite 0, reject 1, undecided 0");
    expect(text).toContain("Avgjørelser (ikke undecided) uten eiergodkjenning: 0.");
    const rows = tableWith(text, "Modul").rows;
    expect(rows[0].slice(4, 10)).toEqual(["reuse", escapeMd("ua.business"), escapeMd("domain_logic_reusable"), "low", "godkjent av eieren", "bruk kontrakten"]);
    expect(rows[1].slice(4, 10)).toEqual(["reject", "(ikke satt)", escapeMd("licence_unclear"), "(ikke satt)", "godkjent av eier", ""]);
    // «(tom)» og tellingen står for en rad uten godkjenning (en mapping kan ikke lenger gi det for en avgjørelse, så raden lages for hånd): rapporten skjuler det aldri
    const hand = applyMapping(miniInv, raw, REGISTRY).map((r) => (r.id === "." ? { ...r, owner_approval: "" } : r));
    const manual = renderReport({ inventory: miniInv, rows: hand, verdict: evaluateGate(miniInv), scanner: await getScanner(), mappingGiven: true });
    expect(manual).toContain("Avgjørelser (ikke undecided) uten eiergodkjenning: 1.");
    expect(tableWith(manual, "Modul").rows[0].slice(4, 10)).toEqual(["reuse", escapeMd("ua.business"), escapeMd("domain_logic_reusable"), "low", "(tom)", "bruk kontrakten"]);
    // en undecided-rad uten godkjenning står også som «(tom)», men telles ikke som en avgjørelse uten godkjenning
    expect(tableWith(none.text, "Modul").rows[0][8]).toBe("(tom)");
    expect(none.text).toContain("uten eiergodkjenning: 0.");
  });

  it("tabell- og API-kandidater vises med fil og linje, og Business Graph-feltet er TOMT i hver rad", async () => {
    const { text } = await render(miniInv);
    const tables = tableWith(text, "Tabellkandidat");
    expect(tables.header).toEqual(["Tabellkandidat", "Fil", "Linje", "Business Graph-felt"]);
    expect(tables.rows.map((r) => r.slice(0, 3))).toEqual([
      ["customers", escapeMd("db/migrations/001_init.sql"), "1"],
      [escapeMd("public.orders"), escapeMd("db/migrations/001_init.sql"), "3"],
      ["notes", escapeMd("db/migrations/002_extra.sql"), "1"]
    ]);
    const api = tableWith(text, "API-definisjonsfil");
    expect(api.rows).toEqual([[escapeMd("api/openapi.yaml"), ""]]);
    for (const t of [tables, api]) {
      expect(t.header.at(-1)).toBe("Business Graph-felt");
      expect(t.rows.length).toBeGreaterThan(0);
      for (const row of t.rows) expect(row.at(-1)).toBe("");
    }
    expect(text).toContain("Rutemønstre i kildefiler (antall, ikke tolket): 2");
    expect(text).toContain("Rutemønstre i kildefiler (antall, ikke tolket): 1");
    expect(text).toContain("kartleggingen mot Business Graph hører til JX4b");
  });

  it("uten kandidater står det; moduler med mulig utgåtte deler listes", async () => {
    const w = ws("report-nocand");
    writeTree(w.src, { "README.md": "# x\n" });
    const none = await render(await inventoryOf(w.src));
    expect(none.text).toContain("Ingen tabell- eller API-kandidater funnet i inventaret.");
    const { text } = await render(miniInv);
    expect(text).toContain("Mulig utgåtte deler");
    expect(text).toContain(`- ${escapeMd(".")} (kilderoten): legacy`);
  });

  it("lisensene vises som skrevet, med status og forklaring av alle fire statuskodene", async () => {
    const { text } = await render(miniInv);
    const rows = tableWith(text, "Lisensfelt (som skrevet)") ?? tablesOf(text).find((t) => t.header[1] === "Status");
    expect(rows.rows[0]).toEqual([`${escapeMd(".")} (kilderoten)`, escapeMd("declared_known"), `${escapeMd("package.json")}: MIT`, "LICENSE"]);
    expect(rows.rows[1].slice(0, 3)).toEqual(["reports", escapeMd("declared_unknown"), `${escapeMd("reports/pyproject.toml")}: ${escapeMd("Proprietary-Custom")}`]);
    for (const status of ["declared_known", "declared_unknown", "file_only", "missing"]) expect(text).toContain(`- ${escapeMd(status)}:`);
    expect(text).toContain("alt som ikke er en kjent lisens-id er ukjent og krever eierens beslutning");
  });

  it("importgaten vises med dom, omfang, årsaker med kode og eksempler, og eierbeslutningene", async () => {
    const w = ws("report-gate");
    writeTree(w.src, { ...miniCrm(), "dist/x.js": "x\n", ".git/config": "x\n" });
    const inv = await inventoryOf(w.src);
    const { text } = await render(inv, null, { licenceDecided: ["reports"], historyAccepted: true });
    expect(text).toContain("Dom: **FAIL**");
    expect(text).toContain("hele inventaret");
    const reasons = tableWith(text, "Kode");
    expect(reasons.rows.map((r) => r.slice(0, 3))).toEqual([[escapeMd("build_output"), "FAIL", "1"]]);
    expect(reasons.rows[0][4]).toBe("dist");
    expect(text).toContain("lisens besluttet for 1 moduler; versjonshistorikk akseptert: ja");
    const clean = await render(miniInv, null, { licenceDecided: ["reports"], intended: ["src"] });
    expect(clean.text).toContain("Dom: **PASS**");
    expect(clean.text).toContain("1 valgte stier");
    expect(clean.text).toContain("Ingen årsaker: ingen kjent sperre i inventaret.");
    expect(clean.text).toContain("Gaten er en teknisk kontroll av inventaret, ikke en godkjenning");
  });

  it("de nye advarslene (kopivenstre-lisens og datadumper) og beslutningen om datadumper vises i rapporten (fiksrunde 1, F5)", async () => {
    const w = ws("report-f5");
    writeTree(w.src, { ...miniCrm(), "data/export.csv": "id\n", "gpl/package.json": JSON.stringify({ name: "g", license: "GPL-3.0" }) });
    const inv = await inventoryOf(w.src);
    const warn = await render(inv, null, { licenceDecided: ["reports"] });
    expect(warn.text).toContain("Dom: **WARN**");
    const reasons = tableWith(warn.text, "Kode");
    expect(reasons.rows.map((r) => r.slice(0, 3))).toEqual([[escapeMd("copyleft_declared"), "WARN", "1"], [escapeMd("data_dump_present"), "WARN", "1"]]);
    expect(reasons.rows[0][4]).toBe("gpl");
    expect(reasons.rows[1][4]).toBe(escapeMd("data/export.csv"));
    expect(reasons.rows[1][3]).toContain("heuristikk");
    expect(warn.text).toContain("datadumper akseptert: nei");
    const done = await render(inv, null, { licenceDecided: ["reports", "gpl"], dataDumpsAccepted: true });
    expect(done.text).toContain("Dom: **PASS**");
    expect(done.text).toContain("lisens besluttet for 2 moduler; versjonshistorikk akseptert: nei; datadumper akseptert: ja");
  });

  it("hemmelighetsfunn vises som antall, sti, linje og type: aldri verdien, og navnefunn vises som «navn»", async () => {
    const t = plantedSecrets(31);
    const w = ws("report-secrets");
    writeTree(w.src, { ...miniCrm(), "config/settings.txt": `a = 1\nkey = ${t.token}\n`, [`docs/${t.aws}.md`]: "x\n", ".env": "A=1\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.secret_findings.length).toBeGreaterThanOrEqual(2);
    const { text } = await render(inv);
    expect(text).not.toContain(t.token);
    expect(text).not.toContain(t.aws);
    expect(text).toContain(`Antall funn: ${inv.secret_findings.length}`);
    const byContent = inv.secret_findings.find((f) => f.line > 0);
    const byName = inv.secret_findings.find((f) => f.line === 0);
    const rows = tableWith(text, "Sti").rows;
    expect(rows).toContainEqual([escapeMd(byContent.path), String(byContent.line), escapeMd(byContent.kind)]);
    expect(rows).toContainEqual([escapeMd(byName.path), "navn", escapeMd(byName.kind)]);
    expect(text).toContain("Nøkkel-/credential-lignende filnavn");
    expect(text).toContain("- \\.env");
    expect(text).toContain("Filer med nøkkel-/credential-lignende navn: 1.");
  });

  it("avkortet inventar står uttrykkelig som AVKORTET med takene; et uavkortet sier det motsatte", async () => {
    const w = ws("report-trunc");
    writeTree(w.src, { ...miniCrm(), "a/b/c/d/e.txt": "x\n", "big.txt": "y".repeat(300) });
    const inv = await inventoryOf(w.src, { maxFileBytes: 100, maxDepth: 3 });
    const { text } = await render(inv);
    expect(text).toContain("**Inventaret er AVKORTET**");
    const caps = tableWith(text, "Tak nådd").rows.map((r) => r[0]);
    expect(caps).toEqual(inv.truncation.map((x) => escapeMd(x.reason)));
    expect(caps).toContain(escapeMd("file_size_cap"));
    expect(text).toContain("Filer som ikke ble lest");
    expect(text).toContain("- big\\.txt");
    expect((await render(miniInv)).text).toContain("Inventaret er ikke avkortet av noe tak.");
  });

  it("symlenker, spesialfiler, avgrensede kataloger og det som ikke er analysert står i seksjon 7", async () => {
    const w = ws("report-sec7");
    writeTree(w.base, { "outside/x.txt": "x\n" });
    writeTree(w.src, { ...miniCrm(), "node_modules/x/y.js": "y\n", "target/classes/A.class": "c\n" });
    link("README.md", join(w.src, "alias.md"));
    link(join(w.base, "outside"), join(w.src, "out-link"));
    link("nowhere", join(w.src, "dangling"));
    const { spawnSync } = await import("node:child_process");
    expect(spawnSync("mkfifo", [join(w.src, "pipe")]).status).toBe(0);
    const inv = await inventoryOf(w.src);
    const { text } = await render(inv);
    const section = text.slice(text.indexOf("## 7. Ikke analysert"));
    expect(section).toContain("Git-historikk er ikke skannet");
    expect(section).toContain("Symlenker er aldri fulgt");
    expect(section).toContain(`Symlenker (aldri fulgt): ${escapeMd("inside_root")} 1, ${escapeMd("outside_root")} 1, ${escapeMd("unresolved")} 1.`);
    expect(section).toContain("spesialfiler (FIFO, socket, enhet): 1");
    const pruned = tableWith(section, "Sti").rows;
    expect(pruned).toContainEqual([escapeMd("node_modules"), escapeMd("dependency_cache")]);
    expect(pruned).toContainEqual([escapeMd("target"), escapeMd("build_output")]);
    for (const c of inv.not_analysed) expect(section.length).toBeGreaterThan(c.length);
    expect(section.split("\n").filter((l) => l.startsWith("- ")).length).toBe(inv.not_analysed.length);
  });

  it("lange lister kappes ved 200 rader med «og N til»", async () => {
    const w = ws("report-many");
    writeTree(w.src, { "db/migrations/big.sql": Array.from({ length: 250 }, (_, i) => `CREATE TABLE t${i} (id int);`).join("\n") + "\n" });
    const inv = await inventoryOf(w.src);
    expect(inv.modules[0].table_candidates).toHaveLength(250);
    const { text } = await render(inv);
    expect(tableWith(text, "Tabellkandidat").rows).toHaveLength(200);
    expect(text).toContain("... og 50 til (se inventory.json)");
  });

  it("listen over nøkkel-lignende filnavn kappes ved NØYAKTIG 200: 200 gir ingen «og N til», 201 gir «og 1 til»", async () => {
    const listFor = async (n) => {
      const w = ws(`report-cap-${n}`);
      writeTree(w.src, Object.fromEntries(Array.from({ length: n }, (_, i) => [`secrets/s${String(i).padStart(3, "0")}.txt`, "x\n"])));
      const inv = await inventoryOf(w.src);
      expect(inv.categories.secret_candidate).toBe(n);
      const lines = (await render(inv)).text.split("\n");
      return { items: lines.filter((l) => l.startsWith("- secrets")), more: lines.filter((l) => l.startsWith("... og ")) };
    };
    const exact = await listFor(200);
    expect(exact.items).toHaveLength(200);
    expect(exact.more).toEqual([]);
    const over = await listFor(201);
    expect(over.items).toHaveLength(200);
    expect(over.more).toEqual(["... og 1 til (se inventory.json)"]);
  });

  it("mulig utgåtte deler: de 20 første vises, resten står som «og N til» (20 gir ingen slik rest)", async () => {
    const lineFor = async (n) => {
      const w = ws(`report-retired-${n}`);
      writeTree(w.src, { "package.json": "{}\n", ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`old-${String(i).padStart(2, "0")}/a.js`, "x\n"])) });
      const inv = await inventoryOf(w.src);
      expect(inv.modules[0].possibly_retired).toHaveLength(n);
      const prefix = `- ${escapeMd(".")} (kilderoten): `;
      const line = (await render(inv)).text.split("\n").find((l) => l.startsWith(prefix));
      const body = line.slice(prefix.length);
      const rest = /^(.*?)(?: \.\.\. og (\d+) til)?$/.exec(body);
      return { shown: rest[1].split(", "), more: rest[2] };
    };
    const twenty = await lineFor(20);
    expect(twenty.shown).toHaveLength(20);
    expect(twenty.more).toBeUndefined();
    expect(twenty.shown[0]).toBe(escapeMd("old-00"));
    expect(twenty.shown[19]).toBe(escapeMd("old-19"));
    const many = await lineFor(25);
    expect(many.shown).toHaveLength(20);
    expect(many.shown[19]).toBe(escapeMd("old-19"));
    expect(many.more).toBe("5");
    expect((await lineFor(21)).more).toBe("1");
  });

  it("er deterministisk og uten tidsstempler: samme inndata gir byte-lik tekst", async () => {
    const raw = mappingFor(miniInv, { ".": goodEntry() });
    const a = (await render(miniInv, raw)).text;
    const b = (await render(deepCopy(miniInv), deepCopy(raw))).text;
    expect(a).toBe(b);
    expect(a).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(a).not.toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(a).toContain(`\`${miniInv.content_hash}\``);
  });

  it("kjører ikke uten skanner", async () => {
    const rows = applyMapping(miniInv, null, REGISTRY);
    const verdict = evaluateGate(miniInv);
    for (const scanner of [null, undefined, {}, { scanForSecrets: () => ({ text: "", findings: [] }) }]) expect(() => renderReport({ inventory: miniInv, rows, verdict, scanner, mappingGiven: false })).toThrow(ToolError);
  });
});

/** Gir en modul nytt navn i et GYLDIG (omforseglet) inventar: modulen selv og alt som peker på den. */
function renameModule(inv, from, to) {
  const copy = deepCopy(inv);
  copy.modules.find((m) => m.id === from).id = to;
  for (const list of [copy.files, copy.symlinks, copy.pruned_dirs]) for (const e of list) if (e.module === from) e.module = to;
  return reseal(copy);
}

describe("renderReport: fiendtlig tekst", () => {
  const RLO = String.fromCodePoint(0x202e);
  const ZWSP = String.fromCodePoint(0x200b);
  /** Navn i SQL-migrasjoner: filstiene til tabellkandidatene står i rapporten. */
  const SQL_NAMES = [
    "db/migrations/[klikk](javascript:alert(1)).sql",
    "db/migrations/<img src=x onerror=alert(1)>.sql",
    "db/migrations/| injisert | celle |.sql",
    "db/migrations/# Overskrift.sql",
    "db/migrations/`tikk`.sql",
    "db/migrations/*fet* _kursiv_ ~~strek~~.sql",
    "db/migrations/&amp; &lt;b&gt;.sql",
    `db/migrations/linje${"\n"}brudd.sql`,
    `db/migrations/${RLO}evil${ZWSP}.sql`
  ];

  it("stier og modul-id-er med Markdown og HTML blir ren tekst: ingen rå tagger, lenker, overskrifter eller ekstra tabellceller", async () => {
    const w = ws("report-hostile");
    const files = { ...miniCrm(), "<b>mod</b>/package.json": JSON.stringify({ name: "x", license: "MIT" }), "old-<i>x/a.js": "x\n" };
    for (const [i, name] of SQL_NAMES.entries()) files[name] = `CREATE TABLE hostile_${i} (id int);\n`;
    writeTree(w.src, files);
    const inv = await inventoryOf(w.src);
    const { text } = await render(inv);
    expect(text).not.toContain("<");
    expect(text.split("\n").filter((l) => l.includes(">")).every((l) => l.startsWith("> "))).toBe(true);
    expect(text).not.toContain("](");
    expect(text).not.toContain("![");
    expect(text).not.toContain("javascript:");
    expect(text.split("\n").filter((l) => l.startsWith("#")).every((l) => /^(# CRM-inventar: rapport \(JX4a\)|## [1-7]\. .+|### Modul: .+)$/.test(l))).toBe(true);
    expect(text.split("\n").some((l) => l.startsWith("```") || l.startsWith("~~~"))).toBe(false);
    expect(/[\p{C}\p{Zl}\p{Zp}]/u.test(text.replaceAll("\n", ""))).toBe(false);
    for (const t of tablesOf(text)) for (const row of t.rows) expect(row.length, JSON.stringify(row)).toBe(t.header.length);
    expect(tableWith(text, "Modul").rows.map((r) => r[0])).toContain(escapeMd("<b>mod</b>"));
    const candidates = inv.modules.flatMap((m) => m.table_candidates);
    expect(candidates.filter((c) => c.name.startsWith("hostile_"))).toHaveLength(SQL_NAMES.length);
    const shown = tableWith(text, "Tabellkandidat").rows.map((r) => r[1]);
    for (const c of candidates) expect(shown, c.path).toContain(escapeMd(c.path));
    expect(shown).toContain(escapeMd("db/migrations/| injisert | celle |.sql"));
    expect(shown).toContain(escapeMd("db/migrations/[klikk](javascript:alert(1)).sql"));
    const retired = inv.modules.flatMap((m) => m.possibly_retired);
    expect(retired).toContain("old-<i>x");
    for (const p of retired) expect(text).toContain(escapeMd(p));
  });

  it("notat og eiergodkjenning med Markdown, HTML, kontrolltegn og linjeskift blir ren tekst i én tabellcelle", async () => {
    const note = ["<script>alert(1)</script>", "[x](http://h.example)", "| a | b |", "# Overskrift", "", "```", `${RLO}${ZWSP}`].join("\n");
    const raw = mappingFor(miniInv, { ".": goodEntry({ note, owner_approval: "<b>eier</b> | ok" }) });
    const { text } = await render(miniInv, raw);
    expect(text).not.toContain("<");
    expect(text).not.toContain("](");
    expect(text.split("\n").some((l) => l.startsWith("# Overskrift"))).toBe(false);
    const rows = tableWith(text, "Modul").rows;
    expect(rows.every((r) => r.length === 10)).toBe(true);
    expect(rows[0][9]).toContain("&lt;script&gt;");
    expect(rows[0][8]).toBe(escapeMd("<b>eier</b> | ok"));
    expect(/[\p{C}\p{Zl}\p{Zp}]/u.test(text.replaceAll("\n", ""))).toBe(false);
  });

  it("et notat på 500 tegn vises helt; en hemmelighet i notatet eller godkjenningen er redigert bort og står ikke i rapporten", async () => {
    const long = "a".repeat(500);
    expect((await render(miniInv, mappingFor(miniInv, { ".": goodEntry({ note: long }) }))).text).toContain(long);
    const t = plantedSecrets(32);
    const raw = mappingFor(miniInv, { ".": goodEntry({ note: `se ${t.token} og ${t.aws}`, owner_approval: t.named }), reports: goodEntry({ note: t.pem.replaceAll("\n", " ") }) });
    const { text } = await render(miniInv, raw);
    for (const secret of [t.token, t.aws, t.named, t.pem, t.named.split("=")[1]]) expect(text).not.toContain(secret);
    expect(text).toContain("REDACTED");
  });

  it("en hemmelighet i en håndredigert modul-id eller i et tabellnavn er redigert bort", async () => {
    const t = plantedSecrets(33);
    const inv = deepCopy(renameModule(miniInv, "reports", `${t.token}-mod`));
    inv.modules[0].table_candidates[0].name = t.aws;
    inv.modules[0].licence_fields[0].value = t.token;
    const { text } = await render(reseal(inv));
    expect(text).not.toContain(t.token);
    expect(text).not.toContain(t.aws);
    expect(text).toContain("REDACTED");
  });
});

// ---- fiksrunde 1, F4: rapportens redigeringslag (skanneren FØR escaping) er testet, og siste port ser også den uescapede teksten
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
// Verdier med tegnsetting (understrek, bindestrek, punktum, skråstrek): ETTER escapeMd kjenner skanneren dem ikke igjen (`ghp\_...`), så kun redigeringen FØR escaping beskytter rapporten. Bygget sammensatt ved kjøring.
const slackToken = (seed) => `${"xo"}${"xb-"}${pseudo(24, seed, "0123456789")}-${pseudo(24, seed + 1)}`;
const jwtToken = (seed) => `${"ey"}${"J"}${pseudo(20, seed)}.${"ey"}${"J"}${pseudo(24, seed + 1)}.${pseudo(30, seed + 2)}`;
const webhookUrl = (seed) => `${"https://hooks"}.${"slack"}.${"com"}/services/T${pseudo(8, seed, UPPER)}/B${pseudo(8, seed + 1, UPPER)}/${pseudo(24, seed + 2)}`;
/** De alfanumeriske delene av en verdi (minst 12 tegn): escaping setter kun inn omvendt skråstrek rundt tegnsetting, så en lekkasje viser seg alltid som en av disse delene i den escapede teksten. */
const alnumParts = (value) => value.split(/[^A-Za-z0-9]+/).filter((s) => s.length >= 12);

/** Et GYLDIG (omforseglet), håndredigert inventar med en hemmelighetslignende verdi i hvert felt der rapporten viser tekst fra inventaret. */
function hostileInventory() {
  const t = {
    moduleId: slackToken(111),
    candidate: githubToken(112),
    unread: jwtToken(113),
    manifest: jwtToken(114),
    licenceValue: slackToken(115),
    licenceFile: githubToken(116),
    api: githubToken(117),
    tableName: webhookUrl(118),
    tablePath: jwtToken(119),
    retired: githubToken(120),
    pruned: slackToken(121),
    finding: githubToken(122)
  };
  const inv = deepCopy(renameModule(miniInv, "reports", t.moduleId));
  const root = inv.modules.find((m) => m.id === ".");
  const readme = inv.files.find((f) => f.path === "README.md");
  readme.path = `docs/${t.candidate}.md`;
  readme.category = "secret_candidate";
  inv.secret_findings.push({ path: `names/${t.finding}`, line: 0, kind: "github_token" });
  const guide = inv.files.find((f) => f.path === "docs/guide.md");
  guide.path = `docs/${t.unread}.md`;
  guide.content = "unread";
  guide.sha256 = null;
  guide.flags = ["read_error"];
  root.licence_fields = [{ manifest: `pkg/${t.manifest}/package.json`, value: t.licenceValue }];
  root.licence_status = "declared_unknown";
  root.licence_files = [`${t.licenceFile}/LICENSE`];
  root.api_definition_files = [`api/${t.api}.yaml`];
  root.table_candidates = [{ name: t.tableName, path: `db/${t.tablePath}.sql`, line: 3 }];
  root.possibly_retired = [`old/${t.retired}`];
  inv.pruned_dirs.push({ path: `vendor/${t.pruned}`, kind: "dependency_cache", module: "." });
  // tellerne følger listene, slik at inventaret er gyldig (kun innholdshashen forsegles på nytt)
  inv.categories = Object.fromEntries(CATEGORIES.map((c) => [c, inv.files.filter((f) => f.category === c).length]));
  inv.totals.findings = inv.secret_findings.length;
  inv.totals.unscanned = inv.files.filter((f) => f.content === "unread").length;
  inv.totals.pruned_dirs = inv.pruned_dirs.length;
  return { inv: reseal(inv), tokens: t };
}
const noLeak = (text, tokens, where) => {
  for (const [field, value] of Object.entries(tokens)) {
    expect(alnumParts(value).length, `${field}: testverdien må ha deler å lete etter`).toBeGreaterThan(0);
    for (const part of alnumParts(value)) expect(text.includes(part), `${where}: ${field} lekker`).toBe(false);
  }
};

describe("renderReport: redigeringslaget FØR escaping (fiksrunde 1, F4a)", () => {
  it("forutsetning: skanneren kjenner verdiene rå, men ikke etter escapeMd (derfor kan ikke siste port på escapet tekst erstatte redigeringen)", async () => {
    const scanner = await getScanner();
    for (const make of [slackToken, jwtToken, webhookUrl, githubToken]) {
      const value = make(7);
      expect(scanner.scanForSecrets(value).findings.length, value).toBeGreaterThan(0);
      expect(scanner.scanForSecrets(escapeMd(value)).findings.length, value).toBe(0);
    }
  });

  it("et forseglet, håndredigert inventar med en hemmelighetslignende verdi i hver sti, modul-id, tabellnavn og lisensverdi: rapporten viser REDACTED og ingen del av verdiene", async () => {
    const { inv, tokens } = hostileInventory();
    const { text } = await render(inv);
    noLeak(text, tokens, "report.md");
    expect((text.match(/REDACTED/g) ?? []).length).toBeGreaterThanOrEqual(Object.keys(tokens).length);
    // ...og på hvert sted der en slik verdi står er den byttet ut med en REDACTED-markør
    const tables = tablesOf(text);
    expect(tables.find((x) => x.header[0] === "Modul" && x.header[1] === "Filer").rows[1][0]).toContain("REDACTED");
    const licences = tables.find((x) => x.header[0] === "Modul" && x.header[1] === "Status").rows[0];
    expect((licences[2].match(/REDACTED/g) ?? []).length, "lisensfelt: sti og verdi").toBe(2);
    expect(licences[3]).toContain("REDACTED");
    const cand = tables.find((x) => x.header[0] === "Tabellkandidat").rows[0];
    expect(cand[0]).toContain("REDACTED");
    expect(cand[1]).toContain("REDACTED");
    expect(tables.find((x) => x.header[0] === "API-definisjonsfil").rows[0][0]).toContain("REDACTED");
    const finding = tables.find((x) => x.header[0] === "Sti" && x.header[1] === "Linje").rows[0];
    expect(finding[0]).toContain("REDACTED");
    expect(tables.find((x) => x.header[0] === "Sti" && x.header[1] === "Type").rows[0][0]).toContain("REDACTED");
    const lines = text.split("\n");
    const startOf = (prefix) => lines.findIndex((l) => l.startsWith(prefix));
    for (const prefix of ["Mulig utgåtte deler", "Nøkkel-/credential-lignende filnavn", "Filer som ikke ble lest"]) {
      const at = startOf(prefix);
      expect(at, prefix).toBeGreaterThanOrEqual(0);
      expect(lines[at + 2], prefix).toContain("REDACTED");
    }
  });

  it("notat og eiergodkjenning med hemmelighetslignende verdier med tegnsetting er redigert bort i rapporten", async () => {
    const note = `se ${slackToken(131)} og ${jwtToken(132)}`;
    const approval = `ok ${githubToken(133)}`;
    const raw = mappingFor(miniInv, { ".": goodEntry({ note, owner_approval: approval }) });
    const { text } = await render(miniInv, raw);
    noLeak(text, { note, approval }, "report.md");
    expect(tableWith(text, "Modul").rows[0][8]).toContain("REDACTED");
    expect(tableWith(text, "Modul").rows[0][9]).toContain("REDACTED");
  });

  it("hele kommandoen: samme inventar gir exit 0 og en rapport uten noen del av verdiene (stdout, stderr og report.md)", async () => {
    const { inv, tokens } = hostileInventory();
    const w = ws("cli-f4a");
    const file = join(w.base, "hostile-f4a.json");
    realFs.writeFileSync(file, canonicalJson(inv));
    const r = await run(["--inventory", file, "--out", w.out("rep")]);
    expect(r.code).toBe(0);
    noLeak(r.out + r.err, tokens, "stdout/stderr");
    const files = readAllText(w.out("rep"));
    expect(files.map((f) => f.path.endsWith(REPORT_FILE))).toEqual([true]);
    noLeak(files[0].text, tokens, REPORT_FILE);
    expect(files[0].text).toContain("REDACTED");
  });
});

describe("unescapeMd og siste port på den uescapede teksten (fiksrunde 1, F4b)", () => {
  const BIDI = [0x202e, 0x2028, 0x200b].map((c) => String.fromCodePoint(c)).join("");
  const ALPHABET = `abcXYZ019 &;<>"'${BS}/|[]()*_~#!-.:,${"\n"}${"\r"}${"\t"}${BIDI}æøå`;

  it("er den omvendte av escapeMd (linjeskift flatet til mellomrom): faste tilfeller og 400 tilfeldige strenger med tegnsetting, entitetslignende tekst, omvendte skråstreker og bidi-tegn", () => {
    const fixed = ["", "abc", "&amp;", "&lt;b&gt;", "&quot;&#39;", "&unknown;", "&", "&&", `${BS}`, `${BS}${BS}`, `a${BS}`, `${BS}&amp;`, `${BS}n${BS}.`, "[x](javascript:alert(1))", "a\nb\r\nc", `x${BIDI}y`, "ghp_abc-def.ghi/jkl"];
    for (const s of fixed) expect(unescapeMd(escapeMd(s)), JSON.stringify(s)).toBe(flatten(s));
    for (let seed = 1; seed <= 400; seed += 1) {
      const s = pseudo(1 + (seed % 48), seed, ALPHABET);
      expect(unescapeMd(escapeMd(s)), JSON.stringify(s)).toBe(flatten(s));
    }
  });

  it("er ETT gjennomløp: en entitet som selv ser ut som en entitet avkodes kun én gang, og en omvendt skråstrek foran noe annet enn ASCII-tegnsetting står som den er", () => {
    expect(unescapeMd("&amp;lt;")).toBe("&lt;");
    expect(unescapeMd("&amp;amp;")).toBe("&amp;");
    expect(unescapeMd(`${BS}&amp;`)).toBe("&amp;");
    expect(unescapeMd(`${BS}${BS}n`)).toBe(`${BS}n`);
    expect(unescapeMd(`a${BS}b`)).toBe(`a${BS}b`);
    expect(unescapeMd(`a${BS}`)).toBe(`a${BS}`);
    expect(unescapeMd(`${BS}æ${BS} `)).toBe(`${BS}æ${BS} `);
    expect(unescapeMd("&lt;b&gt; &quot;x&quot; &#39;y&#39; &amp;")).toBe(`<b> "x" 'y' &`);
    expect(unescapeMd("&nbsp; &#x41; &lt &amp")).toBe("&nbsp; &#x41; &lt &amp");
    expect(unescapeMd(42)).toBe("42");
  });

  it("en verdi med tegnsetting er bare synlig for skanneren i den uescapede teksten: en rapport med den stanses av siste port (exit 2), ingenting skrives, og meldingen har kun typen", async () => {
    const real = await getScanner();
    const marker = "zz.hostile_marker-77";
    const flagging = { scanForSecrets: (t) => (t.includes(marker) ? { text: t, findings: [{ kind: "named_secret", count: 1 }] } : real.scanForSecrets(t)), scanSecretSpans: real.scanSecretSpans };
    const s = stage("cli-f4b-flag", miniCrm());
    const { inv } = await s.prepare();
    const file = join(s.w.base, "marker-inventory.json");
    realFs.writeFileSync(file, canonicalJson(renameModule(inv, "reports", marker)));
    const r = await run(["--inventory", file, "--out", s.w.out("rep")], { scanner: flagging });
    expect(r.code).toBe(2);
    expect(r.err).toBe("rapporten (uescapet) inneholder noe som ligner en hemmelighet (named_secret): ingenting er skrevet\n");
    expect(r.out).toBe("");
    expect(r.err).not.toContain(marker);
    expect(realFs.existsSync(s.w.out("rep"))).toBe(false);
    // samme inventar uten funn i noen visning: rapporten skrives, og markøren står der escapet
    const ok = await run(["--inventory", file, "--out", s.w.out("ok")]);
    expect(ok.code).toBe(0);
    const report = realFs.readFileSync(join(s.w.out("ok"), REPORT_FILE), "utf8");
    expect(report).not.toContain(marker);
    expect(report).toContain(escapeMd(marker));
  });

  it("en sammensetning som først ser ut som `navn: verdi` etter at escapeMd er lest tilbake (lisensfeltets sti og verdi) stanser rapporten: verdien står aldri i utdata", async () => {
    const scanner = await getScanner();
    const blob = pseudo(30, 141);
    const inv = deepCopy(miniInv);
    const root = inv.modules.find((m) => m.id === ".");
    root.licence_fields = [{ manifest: "config/api_key", value: blob }];
    root.licence_status = "declared_unknown";
    const sealed = reseal(inv);
    // forutsetning: hver del for seg og den escapede teksten er ren, den uescapede er det ikke
    expect(scanner.scanForSecrets("config/api_key").findings).toEqual([]);
    expect(scanner.scanForSecrets(blob).findings).toEqual([]);
    const { text } = await render(sealed);
    expect(text).toContain(blob);
    expect(scanner.scanForSecrets(text).findings).toEqual([]);
    expect(scanner.scanForSecrets(unescapeMd(text)).findings.map((f) => f.kind)).toEqual(["named_secret"]);
    // hele kommandoen
    const w = ws("cli-f4b-compose");
    const file = join(w.base, "compose-inventory.json");
    realFs.writeFileSync(file, canonicalJson(sealed));
    const r = await run(["--inventory", file, "--out", w.out("rep")]);
    expect(r.code).toBe(2);
    expect(r.err).toBe("rapporten (uescapet) inneholder noe som ligner en hemmelighet (named_secret): ingenting er skrevet\n");
    expect(r.out + r.err).not.toContain(blob);
    expect(realFs.existsSync(w.out("rep"))).toBe(false);
  });

  it("ingen falske positiver i vanlig bruk: den uescapede teksten av vanlige rapporter (uten og med avgjørelser, med redigerte hemmeligheter i alle felt) har ingen funn", async () => {
    const scanner = await getScanner();
    const t = plantedSecrets(143);
    const decided = mappingFor(miniInv, { ".": goodEntry({ owner_approval: "godkjent av eieren", note: "bruker en tabell kalt user_password og en sti som auth/token/keys" }), reports: goodEntry({ decision: "reject", target_component: null, reason_code: "licence_unclear", risk: null, owner_approval: "avvist", note: `ser ${t.token} og ${t.aws}` }) });
    const hostile = hostileInventory().inv;
    for (const [label, inv, raw] of [["uten mapping", miniInv, null], ["med avgjørelser", miniInv, decided], ["håndredigert inventar", hostile, null]]) {
      const { text } = await render(inv, raw);
      expect(scanner.scanForSecrets(text).findings, `${label}: escapet`).toEqual([]);
      expect(scanner.scanForSecrets(unescapeMd(text)).findings, `${label}: uescapet`).toEqual([]);
    }
    const { text } = await render(miniInv, decided);
    expect(unescapeMd(text)).toContain("[REDACTED:");
  });
});

describe("mapping.json: en avgjørelse krever eiergodkjenning (fiksrunde 1, F6b)", () => {
  const DECIDED = { reuse: {}, extract: { decision: "extract" }, rewrite: { decision: "rewrite" }, reject: { decision: "reject", target_component: null } };
  const cp = (...codes) => codes.map((c) => String.fromCodePoint(c));
  // første rad: kontroll-, format- og skilletegn; andre rad (delta-review, L1): tegn som tegnes tomme selv om de verken er kontroll- eller skilletegn (hangulfyllere, kombinerende grafemforbinder, variasjonsvelgere, khmer-vokal, blankt braille-mønster, objekt-erstatningstegn, et ensomt kombinasjonstegn)
  const BLANK = ["", " ", "\n\t ", ...cp(0x200b, 0x202e, 0xa0, 0x2028, 0xfeff), ...cp(0x3164, 0xffa0, 0x115f, 0x1160, 0x17b4, 0x034f, 0x2800, 0xfffc, 0xfe0f, 0x180b, 0x0300)];
  // synlig tekst i en blanding av usynlige tegn og synlige: godtas (kontroll mot en regex som er blitt for streng)
  const VISIBLE_MIXED = ["ok", " ok ", `${cp(0x3164)[0]}ok${cp(0x2800)[0]}`, `e${cp(0x0301)[0]}`, "å", "OKあ"];
  const apply = (entry) => applyMapping(miniInv, mappingFor(miniInv, { ".": entry }), REGISTRY);

  it("reuse, extract, rewrite og reject uten en eiergodkjenning med synlig tekst avvises (exit 2, kun feltsti), også når den bare er blanke eller usynlige tegn", () => {
    for (const [decision, over] of Object.entries(DECIDED)) {
      for (const approval of BLANK) {
        let err;
        try {
          apply(goodEntry({ ...over, owner_approval: approval }));
        } catch (e) {
          err = e;
        }
        expect(err, `${decision} ${JSON.stringify(approval)}`).toBeInstanceOf(MappingError);
        expect(err).toMatchObject({ code: "mapping_invalid", exitCode: 2, message: `mapping.modules nr. 1.owner_approval: påkrevd for ${decision}` });
      }
      for (const approval of VISIBLE_MIXED) expect(apply(goodEntry({ ...over, owner_approval: approval }))[0], `${decision} ${JSON.stringify(approval)}`).toMatchObject({ decision, owner_approval: approval });
    }
  });

  it("undecided trenger ingen eiergodkjenning (og kan ha en), og de andre feltfeilene har fortsatt forrang med sin egen feltsti", () => {
    for (const approval of ["", " ", "avventer eieren"]) {
      const rows = apply(goodEntry({ decision: "undecided", target_component: null, reason_code: null, risk: null, owner_approval: approval }));
      expect(rows[0]).toMatchObject({ decision: "undecided", owner_approval: approval });
    }
    for (const [entry, fragment] of [
      [goodEntry({ target_component: null, owner_approval: "" }), ".target_component"],
      [goodEntry({ reason_code: null, owner_approval: "" }), ".reason_code"],
      [goodEntry({ risk: null, owner_approval: "" }), ".risk"],
      [goodEntry({ decision: "bogus", owner_approval: "" }), ".decision"]
    ]) expect(() => apply(entry), fragment).toThrow(fragment);
  });

  it("hele kommandoen: en avgjørelse uten godkjenning gir exit 2 og ingen rapport; med godkjenning skrives rapporten", async () => {
    const s = stage("cli-f6b", miniCrm(), (inv) => mappingFor(inv, { ".": goodEntry({ owner_approval: "" }) }));
    const { invFile, mapFile } = await s.prepare();
    const bad = await run(["--inventory", invFile, "--out", s.w.out("bad"), "--mapping", mapFile]);
    expect(bad.code).toBe(2);
    expect(bad.err).toBe("mapping.modules nr. 1.owner_approval: påkrevd for reuse\n");
    expect(bad.out).toBe("");
    expect(realFs.existsSync(s.w.out("bad"))).toBe(false);
    const fixed = join(s.w.base, "mapping-ok.json");
    realFs.writeFileSync(fixed, JSON.stringify(mappingFor(JSON.parse(realFs.readFileSync(invFile, "utf8")), { ".": goodEntry() })));
    const ok = await run(["--inventory", invFile, "--out", s.w.out("ok"), "--mapping", fixed]);
    expect(ok.code).toBe(0);
    expect(realFs.readFileSync(join(s.w.out("ok"), REPORT_FILE), "utf8")).toContain("godkjent av eieren");
  });
});

describe("mapping.json: hemmeligheter i notat og eiergodkjenning avvises (fiksrunde 1, F6a)", () => {
  const FIELDS = ["note", "owner_approval"];
  const values = () => [githubToken(151), slackToken(152), jwtToken(153), webhookUrl(154), `se ${githubToken(155)} her`, plantedSecrets(156).named, plantedSecrets(157).pem.replaceAll("\n", " ")];

  it("assertMappingFreeOfSecrets: avviser med feltsti og funntyper, aldri verdien (også verdier med tegnsetting som escapingen ville skjult)", async () => {
    const scanner = await getScanner();
    for (const field of FIELDS) {
      for (const value of values()) {
        const raw = mappingFor(miniInv, { ".": goodEntry(), reports: goodEntry({ [field]: value }) });
        let err;
        try {
          assertMappingFreeOfSecrets(scanner, raw);
        } catch (e) {
          err = e;
        }
        expect(err, `${field}: ${value.slice(0, 5)}`).toBeInstanceOf(MappingError);
        expect(err).toMatchObject({ code: "mapping_invalid", exitCode: 2 });
        expect(err.message).toMatch(new RegExp(`^mapping\\.modules nr\\. 2\\.${field}: ligner en hemmelighet \\([a-z_, ]+\\); fjern den fra mapping\\.json$`));
        for (const part of alnumParts(value)) expect(err.message.includes(part)).toBe(false);
      }
    }
  });

  it("assertMappingFreeOfSecrets: rene felt, feilformede mappinger og for lange felt gir ingen feil her (resten er applyMappings jobb)", async () => {
    const scanner = await getScanner();
    const clean = mappingFor(miniInv, { ".": goodEntry({ note: "bruk kontrakten", owner_approval: "godkjent av eieren" }) });
    const long = mappingFor(miniInv, { ".": goodEntry({ note: `${githubToken(158)}${"x".repeat(600)}` }) });
    const longApproval = mappingFor(miniInv, { ".": goodEntry({ owner_approval: `${githubToken(159)}${"y".repeat(250)}` }) });
    for (const raw of [clean, null, undefined, 5, "x", [], {}, { modules: null }, { modules: [] }, { modules: { ".": 5 } }, { modules: { ".": null } }, { modules: { ".": { note: 5, owner_approval: null } } }, long, longApproval]) {
      expect(() => assertMappingFreeOfSecrets(scanner, raw)).not.toThrow();
    }
    // de for lange feltene avvises likevel av selve valideringen, uten å vise verdien
    expect(() => applyMapping(miniInv, long, REGISTRY)).toThrow(/\.note: må være tekst på høyst 500 tegn/);
    expect(() => applyMapping(miniInv, longApproval, REGISTRY)).toThrow(/\.owner_approval: må være tekst på høyst 200 tegn/);
    expect(() => assertMappingFreeOfSecrets(null, clean)).toThrow(ToolError);
    expect(() => assertMappingFreeOfSecrets(null, mappingFor(miniInv, {}))).toThrow(ToolError);
    expect(() => assertMappingFreeOfSecrets({ scanForSecrets: () => ({ text: "", findings: [] }) }, clean)).toThrow(ToolError);
  });

  it("mappinger med en hemmelighet i notat eller godkjenning leses ikke av rapporten: exit 2, ingenting skrevet, og verdien står ikke i noen utskrift", async () => {
    for (const field of FIELDS) {
      const value = field === "note" ? `se ${githubToken(161)}` : slackToken(162);
      const s = stage(`cli-f6a-${field}`, miniCrm(), (inv) => mappingFor(inv, { ".": goodEntry(), reports: goodEntry({ decision: "undecided", target_component: null, reason_code: null, risk: null, [field]: value }) }));
      const { invFile, mapFile } = await s.prepare();
      const r = await run(["--inventory", invFile, "--out", s.w.out("rep"), "--mapping", mapFile]);
      expect(r.code, field).toBe(2);
      expect(r.err).toMatch(new RegExp(`^mapping\\.modules nr\\. 2\\.${field}: ligner en hemmelighet \\((github_token|slack_token)\\); fjern den fra mapping\\.json\\n$`));
      expect(r.out).toBe("");
      for (const part of alnumParts(value)) expect(r.out + r.err).not.toContain(part);
      expect(realFs.existsSync(s.w.out("rep"))).toBe(false);
    }
  });
});

describe("utdatamappen byttet etter planleggingen (fiksrunde 1, F8)", () => {
  it("mot en symlenke til kilden: verken report.md eller mapping.json havner i kilden, exit 2", async () => {
    for (const extra of [[], ["--init-mapping"]]) {
      const s = stage(`cli-f8-${extra.length}`, miniCrm());
      const { invFile } = await s.prepare();
      realFs.mkdirSync(s.w.out(), { mode: 0o700 });
      const real = await getScanner();
      let swaps = 0;
      const scanner = {
        scanSecretSpans: real.scanSecretSpans,
        scanForSecrets: (t) => {
          swaps += 1;
          if (swaps === 1) {
            realFs.renameSync(s.w.out(), `${s.w.out()}-flyttet`);
            realFs.symlinkSync(s.w.src, s.w.out());
          }
          return real.scanForSecrets(t);
        }
      };
      const before = snapshot(s.w.src);
      const r = await run(["--inventory", invFile, "--out", s.w.out(), ...extra], { scanner });
      expect(swaps, extra.join(" ")).toBeGreaterThan(0);
      expect(r.code, extra.join(" ")).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toContain("kildemappen");
      expect(snapshot(s.w.src)).toBe(before);
      expect(realFs.existsSync(join(s.w.src, REPORT_FILE))).toBe(false);
      expect(realFs.existsSync(join(s.w.src, MAPPING_FILE))).toBe(false);
      expect(realFs.readdirSync(`${s.w.out()}-flyttet`)).toEqual([]);
    }
  });

  it("mot en symlenke til en annen mappe: nektes også (målet er ikke lenger det som ble sjekket), og ingenting skrives dit", async () => {
    const s = stage("cli-f8-other", miniCrm());
    const { invFile } = await s.prepare();
    realFs.mkdirSync(s.w.out(), { mode: 0o700 });
    const other = join(s.w.base, "annen");
    realFs.mkdirSync(other);
    const real = await getScanner();
    let swaps = 0;
    const scanner = {
      scanSecretSpans: real.scanSecretSpans,
      scanForSecrets: (t) => {
        swaps += 1;
        if (swaps === 1) {
          realFs.renameSync(s.w.out(), `${s.w.out()}-flyttet`);
          realFs.symlinkSync(other, s.w.out());
        }
        return real.scanForSecrets(t);
      }
    };
    const r = await run(["--inventory", invFile, "--out", s.w.out()], { scanner });
    expect(r.code).toBe(2);
    expect(r.err).toBe("utdatamappen er endret siden den ble sjekket: ingenting er skrevet\n");
    expect(realFs.readdirSync(other)).toEqual([]);
  });
});

describe("crm-report main()", () => {
  it("--init-mapping skriver et tomt mapping.json (modus 0600), og kjøres det igjen overskrives ingenting", async () => {
    const s = stage("cli-init", miniCrm());
    const { inv, invFile } = await s.prepare();
    const out = s.w.out();
    const r = await run(["--inventory", invFile, "--out", out, "--init-mapping"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("alle undecided");
    const written = realFs.readFileSync(join(out, MAPPING_FILE), "utf8");
    expect(written).toBe(canonicalJson(initialMapping(inv)));
    expect(realFs.statSync(join(out, MAPPING_FILE)).mode & 0o077).toBe(0);
    expect(realFs.readdirSync(out)).toEqual([MAPPING_FILE]);
    const again = await run(["--inventory", invFile, "--out", out, "--init-mapping"]);
    expect(again.code).toBe(2);
    expect(realFs.readFileSync(join(out, MAPPING_FILE), "utf8")).toBe(written);
  });

  it("rapporten skrives til report.md (modus 0600), også når importgaten sier FAIL, og en eksisterende fil overskrives aldri", async () => {
    const s = stage("cli-report", { ...miniCrm(), ".env": "A=1\n", "dist/x.js": "x\n" });
    const { invFile } = await s.prepare();
    const out = s.w.out();
    const r = await run(["--inventory", invFile, "--out", out]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Rapport skrevet: ${REPORT_FILE}`);
    expect(r.out).toContain("importgate: FAIL");
    const text = realFs.readFileSync(join(out, REPORT_FILE), "utf8");
    expect(text).toContain("Dom: **FAIL**");
    expect(realFs.statSync(join(out, REPORT_FILE)).mode & 0o077).toBe(0);
    const again = await run(["--inventory", invFile, "--out", out]);
    expect(again.code).toBe(2);
    expect(again.err).toContain("overskriver aldri");
    expect(realFs.readFileSync(join(out, REPORT_FILE), "utf8")).toBe(text);
  });

  it("hele flyten: tomt skjelett, avgjørelse for hånd, rapport med avgjørelsen, mot det ekte komponentregisteret", async () => {
    const s = stage("cli-flow", miniCrm());
    const { inv, invFile } = await s.prepare();
    const initDir = s.w.out("init");
    expect((await run(["--inventory", invFile, "--out", initDir, "--init-mapping"])).code).toBe(0);
    const mapping = JSON.parse(realFs.readFileSync(join(initDir, MAPPING_FILE), "utf8"));
    mapping.modules["."] = goodEntry({ decision: "extract", target_component: "ua.business", reason_code: "data_model_reusable", risk: "medium", note: "kun datamodellen" });
    const mapFile = join(s.w.base, "mapping-filled.json");
    realFs.writeFileSync(mapFile, JSON.stringify(mapping));
    const repDir = s.w.out("rep");
    const r = await run(["--inventory", invFile, "--out", repDir, "--mapping", mapFile, "--licence-decided", "reports"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("avgjort: 1");
    expect(r.out).toContain("importgate: PASS");
    const text = realFs.readFileSync(join(repDir, REPORT_FILE), "utf8");
    expect(text).toContain(escapeMd("ua.business"));
    expect(text).toContain("kun datamodellen");
    expect(text).toContain(`\`${inv.content_hash}\``);
    expect(text).toContain("Avgjørelser (ikke undecided) uten eiergodkjenning: 0.");
  });

  it("--intended og --licence-decided og --history-accepted regnes med i dommen i rapporten", async () => {
    const s = stage("cli-opts", { ...miniCrm(), ".git/config": "[core]\n", "outside/.env": "A=1\n" });
    const { invFile } = await s.prepare();
    const a = s.w.out("a");
    expect((await run(["--inventory", invFile, "--out", a, "--intended", "src", "--history-accepted"])).code).toBe(0);
    const text = realFs.readFileSync(join(a, REPORT_FILE), "utf8");
    expect(text).toContain("Dom: **PASS**");
    expect(text).toContain("1 valgte stier");
    expect(text).toContain("versjonshistorikk akseptert: ja");
    const b = s.w.out("b");
    expect((await run(["--inventory", invFile, "--out", b])).code).toBe(0);
    expect(realFs.readFileSync(join(b, REPORT_FILE), "utf8")).toContain("Dom: **FAIL**");
    expect((await run(["--inventory", invFile, "--out", s.w.out("c"), "--licence-decided", "no-such-module"])).code).toBe(2);
    expect(realFs.existsSync(s.w.out("c"))).toBe(false);
  });

  it("--data-dumps-accepted regnes med i dommen i rapporten og kan ikke kombineres med --init-mapping (fiksrunde 1, F5)", async () => {
    const s = stage("cli-f5", { ...miniCrm(), "data/export.csv": "id\n" });
    const { invFile } = await s.prepare();
    const a = s.w.out("a");
    expect((await run(["--inventory", invFile, "--out", a, "--licence-decided", "reports"])).code).toBe(0);
    const warnText = realFs.readFileSync(join(a, REPORT_FILE), "utf8");
    expect(warnText).toContain("Dom: **WARN**");
    expect(warnText).toContain(escapeMd("data_dump_present"));
    const b = s.w.out("b");
    expect((await run(["--inventory", invFile, "--out", b, "--licence-decided", "reports", "--data-dumps-accepted"])).code).toBe(0);
    const passText = realFs.readFileSync(join(b, REPORT_FILE), "utf8");
    expect(passText).toContain("Dom: **PASS**");
    expect(passText).toContain("datadumper akseptert: ja");
    const init = await run(["--inventory", invFile, "--out", s.w.out("c"), "--init-mapping", "--data-dumps-accepted"]);
    expect(init.code).toBe(2);
    expect(init.err).toContain("--init-mapping kan ikke kombineres");
    expect(realFs.existsSync(s.w.out("c"))).toBe(false);
    expect(USAGE).toContain("--data-dumps-accepted");
  });

  it("nekter å skrive i kilden, i repoet og i et git-arbeidstre, og skriver da ingenting", async () => {
    const s = stage("cli-guards", miniCrm());
    const { invFile } = await s.prepare();
    const before = snapshot(s.w.src);
    const inSource = join(s.w.src, "rapport");
    for (const extra of [[], ["--init-mapping"]]) {
      const r = await run(["--inventory", invFile, "--out", inSource, ...extra]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("kildemappen");
    }
    expect(snapshot(s.w.src)).toBe(before);
    const inRepo = join(REPO_ROOT, "tmp-jx4a-report-must-not-exist");
    expect((await run(["--inventory", invFile, "--out", inRepo, "--init-mapping"])).code).toBe(2);
    expect(realFs.existsSync(inRepo)).toBe(false);
    realFs.mkdirSync(join(s.w.base, "wt", ".git"), { recursive: true });
    const inWorktree = join(s.w.base, "wt", "ut");
    const w = await run(["--inventory", invFile, "--out", inWorktree]);
    expect(w.code).toBe(2);
    expect(w.err).toContain("git-arbeidstre");
    expect(realFs.existsSync(inWorktree)).toBe(false);
    const fakeRepo = join(s.w.base, "fake-repo");
    realFs.mkdirSync(fakeRepo);
    const f = await run(["--inventory", invFile, "--out", join(fakeRepo, "ut")], { repoRoot: fakeRepo });
    expect(f.code).toBe(2);
    expect(f.err).toContain("repoet");
  });

  it("kan ikke kjøre uten gyldige valg: lukket melding, exit 2, ingenting skrevet og ingen verdier ekkoet", async () => {
    const s = stage("cli-bad", miniCrm());
    const { invFile } = await s.prepare();
    const secret = plantedSecrets(34).token;
    realFs.writeFileSync(join(s.w.base, "notjson.json"), "{ not json");
    const out = s.w.out("bad");
    const ARGV = [
      [],
      ["--inventory", invFile],
      ["--out", out],
      ["--inventory", invFile, "--out", out, "--bogus", "x"],
      ["--inventory", invFile, "--out", out, secret],
      ["--inventory", invFile, "--out", out, `--${secret}`, "x"],
      ["--inventory", join(s.w.base, "missing.json"), "--out", out],
      ["--inventory", join(s.w.base, "notjson.json"), "--out", out],
      ["--inventory", s.w.base, "--out", out],
      ["--inventory", invFile, "--out", out, "--mapping", join(s.w.base, "missing.json")],
      ["--inventory", invFile, "--out", out, "--mapping", join(s.w.base, "notjson.json")],
      ["--inventory", invFile, "--out", out, "--init-mapping", "--mapping", invFile],
      ["--inventory", invFile, "--out", out, "--init-mapping", "--intended", "src"],
      ["--inventory", invFile, "--out", out, "--init-mapping", "--history-accepted"],
      ["--inventory", invFile, "--out", out, "--init-mapping", "--data-dumps-accepted"],
      ["--inventory", invFile, "--out", out, "--intended", `../${secret}`],
      ["--inventory", invFile, "--out", out, "--inventory", invFile]
    ];
    for (const argv of ARGV) {
      const r = await run(argv);
      expect(r.code, JSON.stringify(argv)).toBe(2);
      expect(r.out).toBe("");
      expect(r.err.length).toBeGreaterThan(0);
      expect(r.err).not.toContain(secret);
      expect(realFs.existsSync(out), JSON.stringify(argv)).toBe(false);
    }
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toBe(USAGE);
  });

  it("en ugyldig mapping gir exit 2 med kun feltsti: ukjent komponent, ukjent modul, annet inventar, ekstra felt; verdiene ekkoes ikke", async () => {
    const secret = plantedSecrets(35).token;
    const variants = [
      (inv) => mappingFor(inv, { ".": goodEntry({ target_component: `vendor.${secret}` }) }),
      (inv) => mappingFor(inv, { [secret]: emptyEntry() }),
      (inv) => ({ ...mappingFor(inv, {}), inventory_content_hash: `sha256:${"1".repeat(64)}` }),
      (inv) => mappingFor(inv, { ".": { ...emptyEntry(), [secret]: "x" } }),
      (inv) => mappingFor(inv, { ".": goodEntry({ decision: secret }) }),
      (inv) => ({ ...mappingFor(inv, {}), schema_version: secret })
    ];
    for (const [i, make] of variants.entries()) {
      const s = stage(`cli-badmap-${i}`, miniCrm(), make);
      const { invFile, mapFile } = await s.prepare();
      const out = s.w.out();
      const r = await run(["--inventory", invFile, "--out", out, "--mapping", mapFile]);
      expect(r.code, `variant ${i}`).toBe(2);
      expect(r.err).toContain("mapping");
      expect(r.err).not.toContain(secret);
      expect(r.out).toBe("");
      expect(realFs.existsSync(out)).toBe(false);
    }
  });

  it("en mapping over 4 MiB leses aldri (exit 2), og et ugyldig eller endret inventar gir exit 2", async () => {
    const s = stage("cli-big", miniCrm(), (inv) => mappingFor(inv, { ".": goodEntry({ note: "x".repeat(4 * 1024 * 1024 + 1) }) }));
    const { inv, invFile, mapFile } = await s.prepare();
    const r = await run(["--inventory", invFile, "--out", s.w.out(), "--mapping", mapFile]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("er over");
    const tampered = deepCopy(inv);
    tampered.totals.files += 1;
    const badFile = join(s.w.base, "tampered.json");
    realFs.writeFileSync(badFile, canonicalJson(tampered));
    const t = await run(["--inventory", badFile, "--out", s.w.out("t")]);
    expect(t.code).toBe(2);
    expect(realFs.existsSync(s.w.out("t"))).toBe(false);
  });

  it("en hemmelighet i en håndredigert modul-id stopper --init-mapping (exit 2, ingenting skrevet), og i rapporten er den redigert bort", async () => {
    const t = plantedSecrets(36);
    const s = stage("cli-secretmod", miniCrm());
    const { inv } = await s.prepare();
    const file = join(s.w.base, "hostile-inventory.json");
    realFs.writeFileSync(file, canonicalJson(renameModule(inv, "reports", `${t.token}-mod`)));
    const init = await run(["--inventory", file, "--out", s.w.out("init"), "--init-mapping"]);
    expect(init.code).toBe(2);
    expect(init.err).toContain("inneholder noe som ligner en hemmelighet");
    expect(init.err).not.toContain(t.token);
    expect(realFs.existsSync(s.w.out("init"))).toBe(false);
    const rep = await run(["--inventory", file, "--out", s.w.out("rep")]);
    expect(rep.code).toBe(0);
    expect(rep.out + rep.err).not.toContain(t.token);
    for (const f of readAllText(s.w.out("rep"))) expect(f.text).not.toContain(t.token);
  });

  it("uten skanner nekter rapporten å kjøre (exit 2), og uventede feil gir kun feiltypen", async () => {
    const s = stage("cli-noscan", miniCrm());
    const { invFile } = await s.prepare();
    const none = await run(["--inventory", invFile, "--out", s.w.out("a")], { scanner: null });
    expect(none.code).toBe(2);
    expect(none.err).toContain("skanner");
    expect(realFs.existsSync(s.w.out("a"))).toBe(false);
    const real = await getScanner();
    const boom = await run(["--inventory", invFile, "--out", s.w.out("b")], { scanner: { scanSecretSpans: real.scanSecretSpans, scanForSecrets: () => { throw new RangeError("details /private"); } } });
    expect(boom.code).toBe(2);
    expect(boom.err).toContain("RangeError");
    expect(boom.err).not.toContain("private");
    expect(realFs.existsSync(s.w.out("b"))).toBe(false);
  });

  it("siste port: finner skanneren noe i hele rapport- eller mappingteksten, skrives ingenting (exit 2), og uten funn lykkes samme kjøring", async () => {
    const s = stage("cli-lastgate", miniCrm());
    const { invFile } = await s.prepare();
    const real = await getScanner();
    const flagging = (marker) => ({
      scanForSecrets: (t) => (t.includes(marker) ? { text: "[REDACTED]", findings: [{ kind: "named_secret", count: 1 }] } : real.scanForSecrets(t)),
      scanSecretSpans: real.scanSecretSpans
    });
    const rep = await run(["--inventory", invFile, "--out", s.w.out("rep")], { scanner: flagging("## 1. Tellinger") });
    expect(rep.code).toBe(2);
    expect(rep.err).toContain("rapporten inneholder noe som ligner en hemmelighet (named_secret): ingenting er skrevet");
    expect(rep.out).toBe("");
    expect(realFs.existsSync(s.w.out("rep"))).toBe(false);
    const init = await run(["--inventory", invFile, "--out", s.w.out("init"), "--init-mapping"], { scanner: flagging('"inventory_content_hash"') });
    expect(init.code).toBe(2);
    expect(init.err).toContain("mapping.json inneholder noe som ligner en hemmelighet (named_secret): ingenting er skrevet");
    expect(realFs.existsSync(s.w.out("init"))).toBe(false);
    const ok = await run(["--inventory", invFile, "--out", s.w.out("ok")], { scanner: flagging("denne teksten finnes ikke i rapporten") });
    expect(ok.code).toBe(0);
    expect(realFs.existsSync(join(s.w.out("ok"), REPORT_FILE))).toBe(true);
  });

  it("registeret kan ikke leses: exit 2 uten rapport (verktøyet gjetter aldri på målkomponenter)", async () => {
    const s = stage("cli-noregistry", miniCrm(), (inv) => mappingFor(inv, { ".": goodEntry() }));
    const { invFile, mapFile } = await s.prepare();
    const emptyRepo = join(s.w.base, "empty-repo");
    realFs.mkdirSync(emptyRepo);
    const r = await run(["--inventory", invFile, "--out", s.w.out(), "--mapping", mapFile], { repoRoot: emptyRepo });
    expect(r.code).toBe(2);
    expect(r.err).toContain("komponentregisteret");
    expect(realFs.existsSync(s.w.out())).toBe(false);
  });

  it("et ugyldig eller endret inventar og --out i kilden: exit 2 og ingenting skrevet, i begge moduser (rapporten validerer FØR den planlegger utdata; fiksrunde 1, F1)", async () => {
    const s = stage("cli-f1-invalid", miniCrm());
    const { inv } = await s.prepare();
    const swapped = deepCopy(inv);
    swapped.source_id = "0".repeat(64);
    const removed = deepCopy(inv);
    delete removed.source_id;
    const before = snapshot(s.w.src);
    for (const [name, broken] of Object.entries({ "tomt-objekt": {}, "endret-source_id": swapped, "fjernet-source_id": removed })) {
      const file = join(s.w.base, `broken-${name}.json`);
      realFs.writeFileSync(file, canonicalJson(broken));
      for (const extra of [[], ["--init-mapping"]]) {
        for (const out of [s.w.src, join(s.w.src, "rapport")]) {
          const r = await run(["--inventory", file, "--out", out, ...extra]);
          expect(r.code, `${name} ${extra.join(" ")} ${out}`).toBe(2);
          expect(r.out).toBe("");
          expect(snapshot(s.w.src)).toBe(before);
        }
      }
    }
  });

  it("--source: kilden oppgitt på kommandolinjen kontrolleres også for et gyldig inventar fra en ANNEN mappe, og må være en mappe utenfor repoet (fiksrunde 1, F1)", async () => {
    const a = stage("cli-src-a", miniCrm());
    const b = stage("cli-src-b", miniCrm());
    await a.prepare();
    const { invFile: fileB } = await b.prepare();
    const beforeA = snapshot(a.w.src);
    const beforeB = snapshot(b.w.src);
    for (const extra of [[], ["--init-mapping"]]) {
      const intoA = await run(["--inventory", fileB, "--source", a.w.src, "--out", join(a.w.src, "rapport"), ...extra]);
      expect(intoA.code).toBe(2);
      expect(intoA.err).toContain("kildemappen");
      const intoB = await run(["--inventory", fileB, "--source", a.w.src, "--out", join(b.w.src, "rapport"), ...extra]);
      expect(intoB.code).toBe(2);
      expect(intoB.err).toContain("kildemappen");
    }
    expect(snapshot(a.w.src)).toBe(beforeA);
    expect(snapshot(b.w.src)).toBe(beforeB);
    const fine = await run(["--inventory", fileB, "--source", a.w.src, "--out", b.w.out("fine")]);
    expect(fine.code).toBe(0);
    expect(realFs.existsSync(join(b.w.out("fine"), REPORT_FILE))).toBe(true);
    const notDir = join(b.w.base, "not-a-dir.txt");
    realFs.writeFileSync(notDir, "x");
    for (const [source, message] of [[join(b.w.base, "missing"), "kildemappen kan ikke leses"], [notDir, "kilden er ikke en mappe"], [REPO_ROOT, "inne i repoet"]]) {
      const r = await run(["--inventory", fileB, "--source", source, "--out", b.w.out("never")]);
      expect(r.code, source).toBe(2);
      expect(r.err, source).toContain(message);
      expect(realFs.existsSync(b.w.out("never"))).toBe(false);
    }
  });
});
