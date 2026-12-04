import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jxActivationVerdict, type JxActivationFile, type JxPortStatusEntry } from "../../../ops/acceptance/jx-activation.mjs";
import { guardedSkipFindings } from "../../../ops/acceptance/test/skip-guard.mjs";
import { evaluateGate, evaluateOrl, gateWeaknesses, makeGateContext } from "../../../packages/contracts/src/program/gates.ts";
import { loadProgramData, makeFileReader } from "../../../packages/contracts/src/program/fs-loader.ts";
import {
  COMPOSE_FILE_RE, activationGuard, blankJsComments, blankYamlComments, composeAssignments, envExampleAssignments, isOffValue, loadActivationSources, onViolations, serviceEnvAssignments, type SourceFile
} from "./fixtures/wpjx0-activation-lib.ts";
import { GATE_RE, KNOWN_WPS, ROOT, allRows, loadMatrix, readJsonFile, realEnv } from "./fixtures/wpjx0-matrix-lib.ts";

/**
 * WP-JX0 (HF5 JX-0, K6, D-JX-01, G-01, PC-1/PC-2): AKTIVERINGSVAKTEN. Alle JX-flagg matrisen deklarerer står AV til eieren har navngitt en D. Vakten feller et flagg som får en PÅ-standardverdi i compose,
 * `infra/local/service-env.mjs` eller `.env.example`, og `jxActivationVerdict(fase, portstatus)` (ren hjelper i ops/acceptance, ikke runtime) svarer ALLTID `activation_decision: false` med en liste over det som mangler.
 * Selv med alle porter PASS er svaret «klar for eierens D-beslutning», aldri «aktiver» (som EV-beredskapen). Ingenting her er koblet til kjøretid: DORMANT, ikke verifisert mot NAS.
 */
interface PhaseSpec {
  title_no: string;
  wps: string[];
  flags: string[];
  activation_requires: string[];
  notes_no: string[];
}
interface ActivationData extends JxActivationFile {
  schema_version: string;
  note_no: string;
  dod_source_no: string;
  phases: Record<string, PhaseSpec>;
}
const activation = readJsonFile(join(ROOT, "config/continuity/activation.json")) as ActivationData;
const env = realEnv();
const { matrix } = loadMatrix();
const rows = allRows(matrix);
const PHASE_IDS = ["JX0", "JX1", "JX2", "JX3", "JX4", "JX5", "JX6", "JX7", "JX8"];
const declaredFlags = [...new Set(rows.flatMap((r) => r.flags))].sort();
const has = (xs: string[], needle: string): boolean => xs.some((x) => x.includes(needle));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function shapeProblems(a: ActivationData): string[] {
  const out: string[] = [];
  const keys = (o: unknown, expected: string[], where: string): void => {
    if (typeof o !== "object" || o === null) {
      out.push(`${where}: ikke et objekt`);
      return;
    }
    for (const k of Object.keys(o)) if (!expected.includes(k)) out.push(`${where}: ukjent felt «${k}»`);
    for (const k of expected) if (!(k in o)) out.push(`${where}: mangler felt «${k}»`);
  };
  keys(a, ["schema_version", "note_no", "dod_source_no", "phases"], "activation.json");
  if (a.schema_version !== "1.0.0") out.push("schema_version må være 1.0.0");
  if (JSON.stringify(Object.keys(a.phases ?? {})) !== JSON.stringify(PHASE_IDS)) out.push(`fasene er pinnet til ${PHASE_IDS.join(", ")}`);
  const wpSeen: string[] = [];
  const flagSeen: string[] = [];
  for (const [id, p] of Object.entries(a.phases ?? {})) {
    keys(p, ["title_no", "wps", "flags", "activation_requires", "notes_no"], id);
    if (typeof p.title_no !== "string" || p.title_no.length < 5) out.push(`${id}: title_no mangler`);
    for (const w of p.wps ?? []) {
      wpSeen.push(w);
      if (!(KNOWN_WPS as readonly string[]).includes(w)) out.push(`${id}: ukjent WP ${w}`);
    }
    for (const f of p.flags ?? []) {
      flagSeen.push(f);
      if (!/^JARVIS_[A-Z0-9_]{2,60}$/.test(f)) out.push(`${id}: ugyldig flaggnavn ${f}`);
    }
    const req = p.activation_requires ?? [];
    if (new Set(req).size !== req.length) out.push(`${id}: duplikate porter`);
    for (const g of req) {
      if (!GATE_RE.test(g)) out.push(`${id}: ugyldig port ${g}`);
      else if (!g.startsWith("HF1-DOD-") && !env.gateIds.has(g)) out.push(`${id}: porten ${g} finnes ikke i indeksen`);
    }
    if ((p.flags ?? []).length > 0) {
      if (req.length === 0) out.push(`${id}: faser med flagg krever aktiveringsporter`);
      for (const base of ["G01", "G02"]) if (!req.includes(base)) out.push(`${id}: faser med flagg krever ${base} (planverk og eierskap)`);
    }
  }
  if (wpSeen.length !== new Set(wpSeen).size) out.push("en WP står under to faser");
  for (const w of KNOWN_WPS) if (!wpSeen.includes(w)) out.push(`WP ${w} står ikke under noen fase`);
  if (flagSeen.length !== new Set(flagSeen).size) out.push("et flagg står under to faser");
  return out;
}

describe("meta-vakt", () => {
  it("ingen av de vaktede testfilene har en deaktivert eller betinget test (K02: describe.skip på kildevakten ville gitt en grønn, tom kjøring; filene vokter hverandre)", () => {
    expect(guardedSkipFindings(ROOT)).toEqual([]);
  });
});

describe("activation.json: strengt skjema og konsistens med kravmatrisen (virkelige data)", () => {
  it("ingen formfeil: ni pinnede faser, alle 18 WP-er under nøyaktig én fase, gyldige porter som finnes i indeksen", () => {
    expect(shapeProblems(activation)).toEqual([]);
    expect(Object.keys(activation.phases)).toEqual(PHASE_IDS);
    expect(Object.values(activation.phases).flatMap((p) => p.wps)).toHaveLength(KNOWN_WPS.length);
  });
  it("flaggene matrisen deklarerer per fase er nøyaktig flaggene i activation.json, og hvert flagg hører til én fase", () => {
    expect(rows.length).toBeGreaterThan(0);
    for (const ph of PHASE_IDS) {
      const fromRows = [...new Set(rows.filter((r) => r.id.startsWith(`${ph}-`)).flatMap((r) => r.flags))].sort();
      expect(fromRows, ph).toEqual([...(activation.phases[ph]?.flags ?? [])].sort());
    }
    for (const r of rows.filter((x) => x.id.startsWith("G-") || x.id.startsWith("NTB-"))) expect(r.flags, r.id).toEqual([]);
    expect(declaredFlags.length).toBeGreaterThanOrEqual(12);
    expect(declaredFlags.every((f) => /^JARVIS_[A-Z0-9_]+$/.test(f))).toBe(true);
  });
  it("selvtest: ødelagte aktiveringsdata feller (ukjent felt, ukjent port, manglende G01, flagg uten porter, WP som mangler, flagg under to faser)", () => {
    const base = (): ActivationData => clone(activation);
    const a1 = base();
    (a1.phases["JX3"] as unknown as Record<string, unknown>)["ekstra"] = 1;
    expect(has(shapeProblems(a1), "ukjent felt «ekstra»")).toBe(true);
    const a2 = base();
    (a2.phases["JX1"] as PhaseSpec).activation_requires.push("G99");
    expect(has(shapeProblems(a2), "ugyldig port G99")).toBe(true);
    const a3 = base();
    (a3.phases["JX1"] as PhaseSpec).activation_requires = (a3.phases["JX1"] as PhaseSpec).activation_requires.filter((g) => g !== "G01");
    expect(has(shapeProblems(a3), "krever G01")).toBe(true);
    const a4 = base();
    (a4.phases["JX4"] as PhaseSpec).activation_requires = [];
    expect(has(shapeProblems(a4), "faser med flagg krever aktiveringsporter")).toBe(true);
    const a5 = base();
    (a5.phases["JX8"] as PhaseSpec).wps = [];
    expect(has(shapeProblems(a5), "WP WP-JX8 står ikke under noen fase")).toBe(true);
    const a6 = base();
    (a6.phases["JX7"] as PhaseSpec).flags.push("JARVIS_COMMITMENTS");
    expect(has(shapeProblems(a6), "et flagg står under to faser")).toBe(true);
    const a7 = base();
    (a7.phases["JX2"] as PhaseSpec).wps.push("WP-JX3a");
    expect(has(shapeProblems(a7), "en WP står under to faser")).toBe(true);
    const a8 = base();
    delete (a8.phases as Record<string, PhaseSpec>)["JX5"];
    expect(has(shapeProblems(a8), "fasene er pinnet")).toBe(true);
    const a9 = base();
    (a9.phases["JX1"] as PhaseSpec).activation_requires.push("G01");
    expect(has(shapeProblems(a9), "duplikate porter")).toBe(true);
    const a10 = base();
    (a10.phases["JX1"] as PhaseSpec).flags = ["lowercase"];
    expect(has(shapeProblems(a10), "ugyldig flaggnavn")).toBe(true);
  });
});

describe("K6: ingen JX-flagg står PÅ i compose, service-env eller .env.example (virkelige kilder)", () => {
  const sources = loadActivationSources(ROOT);
  it("positiv kontroll: kildene er lest (compose, service-env.mjs og .env.example) og parserne ser ekte flagg-tilordninger", () => {
    expect(sources.map((s) => s.kind).sort()).toEqual(expect.arrayContaining(["compose", "env-example", "service-env"]));
    expect(sources.find((s) => s.kind === "compose")?.text.length).toBeGreaterThan(10_000);
    const flags = ["JARVIS_V2_PUSH_ENABLED", "JARVIS_CONTROL_CENTER_VALUE", "JARVIS_DB_HOST"];
    const compose = sources.filter((s) => s.kind === "compose").flatMap((s) => composeAssignments(s.label, s.text, flags));
    expect(compose.find((a) => a.flag === "JARVIS_V2_PUSH_ENABLED")?.value).toBe("");
    expect(compose.find((a) => a.flag === "JARVIS_DB_HOST")?.value).toBe("postgres");
    const svc = sources.filter((s) => s.kind === "service-env").flatMap((s) => serviceEnvAssignments(s.label, s.text, flags));
    expect(svc.find((a) => a.flag === "JARVIS_DB_HOST")?.value).toBe("postgres");
    const example = sources.filter((s) => s.kind === "env-example").flatMap((s) => envExampleAssignments(s.label, s.text, flags));
    expect(example.find((a) => a.flag === "JARVIS_V2_PUSH_ENABLED")?.value).toBe("false");
    expect(example.find((a) => a.flag === "JARVIS_CONTROL_CENTER_VALUE")?.value).toBe("off");
  });
  it("ingen deklarert flagg har en PÅ-standardverdi i noen kilde", () => {
    expect(declaredFlags.length).toBeGreaterThanOrEqual(12);
    expect(activationGuard(sources, declaredFlags)).toEqual([]);
  });
});

describe("selvtest av aktiveringsvakten: PÅ-standard i hver av de tre kildene feller, AV passerer", () => {
  const FLAG = "JARVIS_FIKTIV_TEST";
  const guard = (kind: SourceFile["kind"], text: string): string[] => activationGuard([{ label: `${kind}.fiksjon`, kind, text }], [FLAG]);
  it("compose: interpolasjon med PÅ-standard, bokstavelig verdi og listeform feller; tom, off, false, 0 og ingen standard gjør ikke", () => {
    for (const v of ["true", "1", "on", "ON", "True", "yes", "enabled", "enforce", "observe"]) {
      expect(has(guard("compose", `      ${FLAG}: "\${${FLAG}:-${v}}"`), `«${v}»`), `interpolasjon ${v}`).toBe(true);
      expect(has(guard("compose", `      ${FLAG}: "${v}"`), `«${v}»`), `bokstavelig ${v}`).toBe(true);
      expect(has(guard("compose", `      - ${FLAG}=${v}`), `«${v}»`), `listeform ${v}`).toBe(true);
    }
    expect(has(guard("compose", `      ${FLAG}: \${${FLAG}-on}`), "«on»")).toBe(true);
    expect(has(guard("compose", `      ${FLAG}: "\${${FLAG}:=1}"`), "«1»")).toBe(true);
    expect(has(guard("compose", `      ${FLAG}: true`), "«true»")).toBe(true);
    for (const ok of [`      ${FLAG}: "\${${FLAG}:-}"`, `      ${FLAG}: "\${${FLAG}:-off}"`, `      ${FLAG}: "\${${FLAG}:-false}"`, `      ${FLAG}: "\${${FLAG}:-0}"`, `      ${FLAG}: "\${${FLAG}}"`, `      ${FLAG}: "off"`, `      # ${FLAG}: "true"`, `      ${FLAG}: "\${${FLAG}:-disabled}"`, `      ${FLAG}: "no"`]) {
      expect(guard("compose", ok), ok).toEqual([]);
    }
    // kommentarlinjer i kolonne 0 hoppes over (prosa), selv når de nevner en interpolasjon med PÅ-standard
    for (const prose of [`# ${FLAG}: "\${${FLAG}:-on}"`, `#${FLAG}: "\${${FLAG}:-true}"`, `# slå på med \${${FLAG}:-1} etter eierens D-beslutning`]) {
      expect(guard("compose", prose), prose).toEqual([]);
    }
  });
  it("service-env: objektverdi og standardverdi i kode med PÅ feller; rene navnelister og AV gjør ikke", () => {
    expect(has(guard("service-env", `  api: { ${FLAG}: "true" },`), "«true»")).toBe(true);
    expect(has(guard("service-env", `  worker: { "${FLAG}": 'on' }`), "«on»")).toBe(true);
    expect(has(guard("service-env", `  const x = process.env.${FLAG} ?? "1";`), "«1»")).toBe(true);
    expect(has(guard("service-env", `  const x = env["${FLAG}"] || 'yes';`), "«yes»")).toBe(true);
    expect(has(guard("service-env", `  api: { ${FLAG}: true }`), "«true»")).toBe(true);
    expect(guard("service-env", `  api: ["${FLAG}", "ANNET"],`)).toEqual([]);
    expect(guard("service-env", `  api: { ${FLAG}: "off" }, // ${FLAG}: "true" i kommentar`)).toEqual([]);
    expect(guard("service-env", `  api: { ${FLAG}: "" }`)).toEqual([]);
    expect(guard("service-env", `  // ${FLAG}: "true"`)).toEqual([]);
  });
  it(".env.example: tilordning og kommentert eksempel med PÅ feller (fila kopieres til .env); AV og prosa gjør ikke", () => {
    for (const v of ["true", "1", "on", "enforce"]) {
      expect(has(guard("env-example", `${FLAG}=${v}`), `«${v}»`)).toBe(true);
      expect(has(guard("env-example", `# ${FLAG}=${v}`), "kommentert eksempel")).toBe(true);
      expect(has(guard("env-example", `export ${FLAG}="${v}"`), `«${v}»`)).toBe(true);
    }
    expect(has(guard("env-example", `${FLAG}=on # slår på`), "«on»")).toBe(true);
    expect(guard("env-example", `# ${FLAG}=off`)).toEqual([]);
    expect(guard("env-example", `${FLAG}=`)).toEqual([]);
    expect(guard("env-example", `# Slå på med ${FLAG}=on etter at eieren har navngitt en D`)).toEqual([]);
    expect(guard("env-example", `# ${FLAG}=false      # standard`)).toEqual([]);
  });
  it("AV-verdiene er nøyaktig tom, off, false, 0, no og disabled (uavhengig av store/små bokstaver)", () => {
    for (const v of ["", "off", "OFF", "false", "False", "0", "no", "disabled", " off "]) expect(isOffValue(v), v).toBe(true);
    for (const v of ["on", "true", "1", "yes", "enabled", "enforce", "observe", "2", "x"]) expect(isOffValue(v), v).toBe(false);
    expect(onViolations([{ source: "s", line: 3, flag: FLAG, value: "on", form: "f" }])).toHaveLength(1);
    expect(onViolations([{ source: "s", line: 3, flag: FLAG, value: "off", form: "f" }])).toEqual([]);
  });
  it("flere kilder og flere flagg: kun de som står PÅ meldes, med kilde og linje", () => {
    const two: SourceFile[] = [
      { label: "a.yml", kind: "compose", text: `x\n  ${FLAG}: "\${${FLAG}:-on}"\n  ANNET: "\${ANNET:-on}"` },
      { label: "b.example", kind: "env-example", text: `${FLAG}=off\nANNET=on` }
    ];
    const v = activationGuard(two, [FLAG]);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("a.yml:2");
    expect(activationGuard(two, [FLAG, "ANNET"])).toHaveLength(3);
  });
});

// L7: fiendtlige former (reviewerens P-A9..P-A11). Vakten er en KONSERVATIV tokenizer: hver forekomst av flagget må kunne leses som en AV-verdi, et rent navn eller en referanse uten standardverdi; alt annet feller.
describe("aktiveringsvakten: fiendtlige former feller (flow-stil, flerlinjeverdier, CRLF, uttrykk, backtick, beregnede nøkler, sammenligninger)", () => {
  const FLAG = "JARVIS_FIKTIV_TEST";
  const guard = (kind: SourceFile["kind"], text: string): string[] => activationGuard([{ label: `${kind}.x`, kind, text }], [FLAG]);
  const must = (kind: SourceFile["kind"], cases: Record<string, string>): void => {
    for (const [name, text] of Object.entries(cases)) expect(guard(kind, text).length, `${kind}: ${name}`).toBeGreaterThan(0);
  };
  const mustPass = (kind: SourceFile["kind"], cases: Record<string, string>): void => {
    for (const [name, text] of Object.entries(cases)) expect(guard(kind, text), `${kind}: ${name}`).toEqual([]);
  };
  it("compose: PÅ-former som tidligere slapp gjennom feller (flow-mapping, flow-liste, verdi på neste linje, tab, små bokstaver, nøstet interpolasjon, andre variabler, blokk-skalar, anker, CRLF)", () => {
    must("compose", {
      flowMapping: `    environment: { ${FLAG}: "true", OTHER: "1" }`,
      flowMappingPlain: `    environment: { OTHER: 1, ${FLAG}: true }`,
      flowList: `    environment: [ "${FLAG}=true" ]`,
      flowListSingle: `    environment: ['${FLAG}=on']`,
      nextLinePlain: `      ${FLAG}:\n        true`,
      nextLineQuoted: `      ${FLAG}:\n        "on"`,
      nextLineInterpolation: `      ${FLAG}:\n        "\${${FLAG}:-true}"`,
      tabIndent: `\t\t${FLAG}: "true"`,
      lowerCase: `      ${FLAG.toLowerCase()}: "true"`,
      nestedInterpolation: `      ${FLAG}: "\${${FLAG}:-\${OTHER:-true}}"`,
      otherVariableDefault: `      ${FLAG}: "\${OTHER:-true}"`,
      compositeValue: `      ${FLAG}: "\${${FLAG}:-}\${OTHER}"`,
      valueThenComment: `      ${FLAG}: "true" # on`,
      hashInsideQuotes: `      ${FLAG}: "true#"`,
      quotedKey: `      "${FLAG}": "true"`,
      singleQuoted: `      '${FLAG}': 'true'`,
      listQuoted: `      - "${FLAG}=true"`,
      listInterpolation: `      - ${FLAG}=\${${FLAG}:-true}`,
      yamlBool: `      ${FLAG}: yes`,
      yamlNull: `      ${FLAG}: ~`,
      foldedBlock: `      ${FLAG}: >-\n        true`,
      literalBlock: `      ${FLAG}: |\n        on`,
      alias: `      ${FLAG}: *on_anchor`,
      tagged: `      ${FLAG}: !!str true`,
      twoOnOneLine: `      A: "x" ${FLAG}: "true"`,
      afterComment: `      x: y # kommentar\n      ${FLAG}: "true"`,
      hashInQuotedValue: `      X: "a # b"\n      ${FLAG}: "true"`,
      flagInsideQuotedAfterHash: `      X: "a # ${FLAG}: true"`,
      multiLineQuotedLooksLikeComment: `      X: "første linje\n      # ${FLAG}: true\n      slutt"`,
      keyWithoutValueThenKey: `      ${FLAG}:\n      OTHER: x`,
      keyAtEndOfFile: `      ${FLAG}:`,
      unknownContext: `      command: ["run", "--${FLAG}", "x"]`,
      inBlockScript: `      command: |\n        export ${FLAG}=true`,
      crlf: `      ${FLAG}: "true"\r\n      OTHER: x\r\n`,
      lonelyCr: `      ${FLAG}: "true"\r      OTHER: x`,
      unicodeLineSeparator: `      OTHER: x${String.fromCodePoint(0x2028)}      ${FLAG}: "true"`
    });
  });
  it("compose: AV-former og kommentarer feller ikke (tom, off, false, 0, kun-når-satt, påkrevd, navn uten verdi, flow med AV, kommentarer og etterfølgende kommentarer, referanser i skript)", () => {
    mustPass("compose", {
      emptyDefault: `      ${FLAG}: "\${${FLAG}:-}"`,
      offDefault: `      ${FLAG}: "\${${FLAG}:-off}"`,
      falseDefault: `      ${FLAG}: "\${${FLAG}:-false}"`,
      noDefault: `      ${FLAG}: "\${${FLAG}}"`,
      onlyWhenSet: `      ${FLAG}: "\${${FLAG}:+true}"`,
      required: `      ${FLAG}: "\${${FLAG}:?sett denne}"`,
      plainRef: `      ${FLAG}: $${FLAG}`,
      literalOff: `      ${FLAG}: "off"`,
      emptyString: `      ${FLAG}: ""`,
      singleFalse: `      ${FLAG}: 'false'`,
      zero: `      ${FLAG}: 0`,
      flowOff: `    environment: { ${FLAG}: "false", OTHER: "1" }`,
      flowPlainOff: `    environment: { ${FLAG}: off, OTHER: 1 }`,
      flowListOff: `    environment: [ "${FLAG}=off", "X=1" ]`,
      listOff: `      - ${FLAG}=false`,
      passThrough: `      - ${FLAG}`,
      nameList: `      environment: [${FLAG}, OTHER]`,
      nextLineOff: `      ${FLAG}:\n        "false"`,
      comment: `      # ${FLAG}: "true"`,
      indentedComment: `      # ${FLAG}: "\${${FLAG}:-true}"`,
      trailingComment: `      ${FLAG}: "false" # slå på med ${FLAG}: "true"`,
      trailingCommentPlain: `      ${FLAG}: false # ${FLAG}=true`,
      commentBlockBefore: `# ${FLAG}=on\n#   ${FLAG}: "true"\n      ${FLAG}: "off"`,
      scriptReference: `      command: |\n        echo "$${FLAG}" "\${${FLAG}}"`,
      crlfOff: `      ${FLAG}: "off"\r\n      OTHER: x\r\n`
    });
  });
  it("compose: en hel fil med CRLF eller lonely CR gir NØYAKTIG samme funn som med LF (ingen blindsone og ingen falske funn)", () => {
    const lf = `services:\n  api:\n    environment:\n      ${FLAG}: "\${${FLAG}:-true}"\n      # ${FLAG}: kommentar\n      OTHER: "x"\n`;
    expect(guard("compose", lf)).toHaveLength(1);
    expect(guard("compose", lf.replace(/\n/g, "\r\n"))).toEqual(guard("compose", lf));
    expect(guard("compose", lf.replace(/\n/g, "\r"))).toEqual(guard("compose", lf));
    const off = lf.replace(":-true", ":-off");
    expect(guard("compose", off.replace(/\n/g, "\r\n"))).toEqual([]);
  });
  it("service-env: backtick, beregnede nøkler, !== «false»-idiomet, ternær, standardverdi via konstant og andre uttrykk feller; AV, rene navn, opt-in-sammenligning og kommentarer gjør ikke", () => {
    must("service-env", {
      backtick: `  api: { ${FLAG}: \`true\` },`,
      templateDefault: `  const v = env.${FLAG} ?? \`on\`;`,
      notEqualsFalse: `  const on = process.env.${FLAG} !== "false";`,
      notEqualsTrue: `  const on = process.env.${FLAG} !== "true";`,
      notEqualsLoose: `  const on = process.env.${FLAG} != "off";`,
      booleanCast: `  const on = Boolean(process.env.${FLAG} ?? true);`,
      computedKey: `  ["${FLAG}"]: "true",`,
      computedKeySingle: `  ['${FLAG}']: 'yes',`,
      spread: `  ...{ ${FLAG}: "1" },`,
      ternary: `  const v = env.${FLAG} ? env.${FLAG} : "true";`,
      defaultViaConstant: `  const D = "true"; const v = env.${FLAG} ?? D;`,
      multilineObject: `  ${FLAG}:\n    "true",`,
      numberOne: `  ${FLAG}: 1,`,
      yesString: `  ${FLAG}: "yes",`,
      upperTrue: `  ${FLAG}: "TRUE",`,
      equalsOffIsAmbiguous: `  const x = process.env.${FLAG} === "false";`,
      call: `  ${FLAG}: String(true),`,
      expressionAfterString: `  ${FLAG}: "off" + extra,`,
      assignment: `  process.env.${FLAG} = "1";`,
      templateText: `  const line = \`${FLAG}=true\`;`,
      crlf: `  api: { ${FLAG}: "true" },\r\n`,
      slashesInUrlDoNotHideTheFlag: `  const u = "http://x"; const o = { ${FLAG}: "true" };`,
      afterBlockComment: `  /* kommentar */ const o = { ${FLAG}: "true" };`
    });
    mustPass("service-env", {
      nameList: `  api: ["${FLAG}", "ANNET"],`,
      lastInList: `  api: ["ANNET", "${FLAG}"];`,
      setOfNames: `  const s = new Set(["${FLAG}"]);`,
      off: `  ${FLAG}: "off",`,
      emptyString: `  ${FLAG}: "",`,
      falseLiteral: `  ${FLAG}: false,`,
      zeroString: `  ${FLAG}: "0",`,
      defaultOff: `  const v = env.${FLAG} ?? "off";`,
      defaultFalse: `  const v = env.${FLAG} || false;`,
      optInEquals: `  const on = process.env.${FLAG} === "true";`,
      optInEqualsOne: `  const on = env.${FLAG} == "1";`,
      truthiness: `  const on = Boolean(process.env.${FLAG});`,
      lineComment: `  // ${FLAG}: "true"`,
      trailingComment: `  api: { ${FLAG}: "off" }, // ${FLAG}: "true"`,
      blockComment: `  /* ${FLAG}: "true" */`,
      multilineBlockComment: `  /*\n   * ${FLAG}: "true"\n   */\n  const x = 1;`,
      crlfOff: `  api: { ${FLAG}: "off" },\r\n`
    });
  });
  it(".env.example: små bokstaver, ## foran, # etter verdi uten mellomrom, interpolasjon i en annen variabel, flerlinjet anførselsstreng og CRLF feller; tom verdi, OFF, kommentert AV og prosa gjør ikke", () => {
    must("env-example", {
      lowerCase: `${FLAG.toLowerCase()}=true`,
      doubleHash: `## ${FLAG}=true`,
      hashWithoutSpace: `${FLAG}=on#kommentar`,
      tabbed: `\t${FLAG}=true`,
      spacesAround: `${FLAG} = true`,
      exportTwoSpaces: `export  ${FLAG}=true`,
      singleQuoted: `${FLAG}='true'`,
      interpolatedInOther: `OTHER=\${${FLAG}:-true}`,
      multiLineQuoted: `${FLAG}="\ntrue"`,
      crlf: `${FLAG}=true\r\nOTHER=x\r\n`,
      commentedCrlf: `# ${FLAG}=on\r\n`,
      commentedExport: `# export ${FLAG}=true`,
      commentedExportQuoted: `#export ${FLAG}="on"`,
      commentedExportTab: `#\texport\t${FLAG}=1`
    });
    mustPass("env-example", {
      empty: `${FLAG}=`,
      upperOff: `${FLAG}=OFF`,
      quotedFalse: `${FLAG}="false"`,
      commentedOff: `# ${FLAG}=off`,
      commentedExportOff: `# export ${FLAG}=off`,
      prose: `# Slå på ${FLAG} etter eierens D-beslutning (sett den til on).`,
      valueOnNextLine: `${FLAG}=\ntrue`,
      trailingComment: `${FLAG}=off # slå på med on`,
      exportZero: `export ${FLAG}=0`,
      interpolatedOff: `OTHER=\${${FLAG}:-}`,
      crlfOff: `${FLAG}=off\r\nOTHER=x\r\n`
    });
  });
  it("en interpolasjon med PÅ-standard gir NØYAKTIG én melding (ingen dobbeltmelding fra nøkkelen og interpolasjonen)", () => {
    expect(guard("compose", `      ${FLAG}: "\${${FLAG}:-true}"`)).toHaveLength(1);
    expect(guard("compose", `      ${FLAG}: "\${${FLAG}:-true}"`)[0]).toContain("«true»");
    expect(guard("service-env", `  ${FLAG}: "true", // ${FLAG}: "off"`)).toHaveLength(1);
    expect(guard("env-example", `${FLAG}=true`)).toHaveLength(1);
  });
  it("en nøkkel uten verdi på samme linje feller med riktig årsak i meldingen: neste linje er et listeelement eller en ny nøkkel (aldri lest som verdi), og en vanlig verdi på neste linje leses som verdi", () => {
    const why = (text: string): string => guard("compose", text).join("\n");
    expect(why(`      ${FLAG}:\n        - a`)).toContain("listeelement");
    expect(why(`      ${FLAG}:\n      OTHER: x`)).toContain("ny nøkkel");
    expect(why(`      ${FLAG}:\n        OTHER: off`)).toContain("ny nøkkel");
    expect(why(`      ${FLAG}:\n        "annen-nøkkel": off`)).toContain("ny nøkkel");
    expect(why(`      ${FLAG}:\n        true`)).toContain("«true»");
    expect(guard("compose", `      ${FLAG}:\n        off`)).toEqual([]);
  });
  it("kildene finnes i alle compose-navn: docker-compose.yml, .override.yml, .prod.yaml og compose.yaml i undermapper (og ikke i bak-filer)", () => {
    const root = mkdtempSync(join(tmpdir(), "jx0-act-"));
    for (const rel of ["infra/local/docker-compose.yml", "infra/local/docker-compose.override.yml", "infra/prod/docker-compose.prod.yaml", "infra/x/y/compose.yaml", "infra/x/compose.yml"]) {
      mkdirSync(join(root, rel.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(root, rel), `services: {}\n`);
    }
    for (const rel of ["infra/local/docker-compose.yml.bak", "infra/local/notes.yml", "infra/local/docker-compose-notes.txt"]) writeFileSync(join(root, rel), "x\n");
    const labels = loadActivationSources(root).map((s) => s.label).sort();
    expect(labels).toEqual(["infra/local/docker-compose.override.yml", "infra/local/docker-compose.yml", "infra/prod/docker-compose.prod.yaml", "infra/x/compose.yml", "infra/x/y/compose.yaml"]);
    expect(COMPOSE_FILE_RE.test("docker-compose.yml.bak")).toBe(false);
  });
  it("de virkelige kildene gir samme positive kontroll og samme funn med CRLF som med LF (en hel Windows-fil er ingen blindsone)", () => {
    const real = loadActivationSources(ROOT);
    const flags = ["JARVIS_V2_PUSH_ENABLED", "JARVIS_CONTROL_CENTER_VALUE", "JARVIS_DB_HOST", ...declaredFlags];
    const crlf = real.map((s) => ({ ...s, text: s.text.replace(/\r?\n/g, "\r\n") }));
    expect(activationGuard(real, declaredFlags)).toEqual([]);
    expect(activationGuard(crlf, declaredFlags)).toEqual([]);
    for (const [a, b] of real.map((s, i) => [s, crlf[i] as SourceFile] as const)) {
      const scan = (s: SourceFile) => (s.kind === "compose" ? composeAssignments : s.kind === "env-example" ? envExampleAssignments : serviceEnvAssignments)(s.label, s.text, flags);
      expect(scan(b), a.label).toEqual(scan(a));
    }
    const compose = crlf.filter((s) => s.kind === "compose").flatMap((s) => composeAssignments(s.label, s.text, flags));
    expect(compose.find((x) => x.flag === "JARVIS_DB_HOST")?.value).toBe("postgres");
    expect(compose.find((x) => x.flag === "JARVIS_V2_PUSH_ENABLED")?.value).toBe("");
  });
});

// Eksakte tolkninger (karakteriseringstester): kommentar-blankingen bevarer tegnposisjoner og linjeskift, og hver form gir en nøyaktig rad (linje, verdi, form, ukjent). De låser grensene i skanneren, ikke bare «feller / feller ikke».
describe("aktiveringsvakten: kommentar-blanking og eksakte tolkninger (karakterisering)", () => {
  const FLAG = "JARVIS_FIKTIV_TEST";
  it("blankYamlComments: kommentarer blir til mellomrom (posisjoner og linjeskift bevares), mens anførselsstrenger (også flerlinjede og med escape) og blokk-skalarer røres ikke", () => {
    const cases: Array<[string, string]> = [
      ["\n# FLAGG: true", "\n             "],
      ["a: 1 # c\nb: 2", "a: 1    \nb: 2"],
      ["a: 'it''s # not' # c", "a: 'it''s # not'    "],
      ["a: 'x' # c\nb: 'y # z'", "a: 'x'    \nb: 'y # z'"],
      ['a: "x \\" # not" # c', 'a: "x \\" # not"    '],
      ['a: "x" # c', 'a: "x"    '],
      ["cmd: |\n  echo # keep\n  more\nnext: 1 # drop", "cmd: |\n  echo # keep\n  more\nnext: 1       "],
      ["cmd: |\n  echo # keep\n\n  more # keep\n# drop\nnext: 1", "cmd: |\n  echo # keep\n\n  more # keep\n      \nnext: 1"],
      ["k: >-\n  folded # keep\n\n  more # keep\nz: 2 # drop", "k: >-\n  folded # keep\n\n  more # keep\nz: 2       "],
      ["k: |2\n  a # keep\nz: 2 # drop", "k: |2\n  a # keep\nz: 2       "],
      ["- |\n  a # keep\n- b # drop", "- |\n  a # keep\n- b       "],
      ["a:\n  b: |\n    # keep\n  c: 1 # drop\n", "a:\n  b: |\n    # keep\n  c: 1       \n"],
      ["x: 'multi\n# inside\nend' # c", "x: 'multi\n# inside\nend'    "],
      ['x: "multi\n# inside\nend" # c', 'x: "multi\n# inside\nend"    '],
      ["# top\nfoo: bar#notcomment", "     \nfoo: bar#notcomment"],
      ["url: http://x/#frag # c", "url: http://x/#frag    "],
      ["k: 'a'\n# c1\nk2: 'b' # c2", "k: 'a'\n    \nk2: 'b'     "],
      ["a: x # c\n\n# d\n", "a: x    \n\n   \n"],
      ['a: "it\'s" # c\nb: 1', 'a: "it\'s"    \nb: 1'],
      ["a: 'say \"hi\"' # c\nb: 1", "a: 'say \"hi\"'    \nb: 1"],
      ["k: w'q # r\nz: 1", "k: w'q    \nz: 1"],
      ["a:'x' # c", "a:'x'    "],
      ['a: "\\\\" # c', 'a: "\\\\"    '],
      ['a: "x\\\\" # c\nb: 1 # d', 'a: "x\\\\"    \nb: 1    '],
      ["# 'x\nb: 1 # drop", "    \nb: 1       "],
      ["# a: 'x\nb: 1 # drop", "       \nb: 1       "],
      ["a: 'x' # c\n# 'y\nb: 1 # d", "a: 'x'    \n    \nb: 1    "],
      ['a: "" # c', 'a: ""    '],
      ["a: '' # c", "a: ''    "],
      ["", ""]
    ];
    for (const [input, expected] of cases) {
      const out = blankYamlComments(input);
      expect(out, JSON.stringify(input)).toBe(expected);
      expect(out.length, "posisjonene bevares").toBe(input.length);
    }
  });
  it("blankJsComments: // og /* */ blir til mellomrom (også over flere linjer og uten avslutning), mens strenger (', \", `) med // inni og en vanlig divisjon røres ikke", () => {
    const cases: Array<[string, string]> = [
      ["// c\nx", "    \nx"],
      ["a /* b */ c", "a         c"],
      ['const u = "http://x"; // c', 'const u = "http://x";     '],
      ["const u = 'a//b'; // c", "const u = 'a//b';     "],
      ["const t = `t//u ${x}`; // c", "const t = `t//u ${x}`;     "],
      ["/* multi\nline */ x // y", "        \n        x     "],
      ["x /* unterminated", "x                "],
      ['const s = "a\\"//b"; // c', 'const s = "a\\"//b";     '],
      ["const s = 'it\\'s //'; // c", "const s = 'it\\'s //';     "],
      ["a = 1; /* c */ b = 2; // d\nc = 3", "a = 1;         b = 2;     \nc = 3"],
      ["'unterminated string // not a comment?\nnext // c", "'unterminated string // not a comment?\nnext     "],
      ["/**/x", "    x"],
      ["/*/ x */ y", "         y"],
      ["a / b // c\nd", "a / b     \nd"],
      ["x = a //c\n/* d */ y", "x = a    \n        y"],
      ["/* a */ /* b */ x", "                x"],
      ["x = `a\nb // in template\nc`; // c", "x = `a\nb // in template\nc`;     "],
      ["x = 1 /* c\n d */ + 2", "x = 1     \n      + 2"],
      ["x // c1\ny // c2", "x      \ny      "],
      ["//", "  "],
      ["/*", "  "],
      ["/", "/"],
      ['x = "\\\\" // c', 'x = "\\\\"     '],
      ['x = "" // c', 'x = ""     '],
      ["x = '' // c", "x = ''     "],
      ["x = `` // c", "x = ``     "],
      ["// a\n* b", "    \n* b"],
      ["/* a *//* b */x", "              x"],
      ["", ""]
    ];
    for (const [input, expected] of cases) {
      const out = blankJsComments(input);
      expect(out, JSON.stringify(input)).toBe(expected);
      expect(out.length, "posisjonene bevares").toBe(input.length);
    }
  });

  type Row = [line: number, value: string, form: string, unknown?: true];
  const rowsOf = (fn: typeof composeAssignments, text: string): Row[] => fn("x", text, [FLAG]).map((a): Row => (a.unknown === true ? [a.line, a.value, a.form, true] : [a.line, a.value, a.form]));
  const NOT_SIMPLE = "verdien er ikke en enkel verdi (blokk-skalar, anker, alias, nøstet samling eller uttrykk)";
  const NOT_READABLE = "forekomsten har en form skanneren ikke kan lese som AV";
  const COMPOSITE = "verdien er sammensatt eller peker på en annen variabel";
  it("compose: hver form gir nøyaktig (linje, verdi, form): interpolasjoner (alle åtte operatorer), referanser, bokstavelige verdier, lister, flow-stil, nøkler uten verdi og alt som ikke kan leses", () => {
    const table: Array<[string, Row[]]> = [
      [`      ${FLAG}: "\${${FLAG}:-true}"`, [[1, "true", "interpolasjon"]]],
      [`      ${FLAG}: "\${${FLAG}-true}"`, [[1, "true", "interpolasjon"]]],
      [`      ${FLAG}: "\${${FLAG}:=true}"`, [[1, "true", "interpolasjon"]]],
      [`      ${FLAG}: "\${${FLAG}=true}"`, [[1, "true", "interpolasjon"]]],
      [`      ${FLAG}: "\${${FLAG}:+true}"`, [[1, "", "interpolasjon uten standardverdi"]]],
      [`      ${FLAG}: "\${${FLAG}+true}"`, [[1, "", "interpolasjon uten standardverdi"]]],
      [`      ${FLAG}: "\${${FLAG}:?m}"`, [[1, "", "interpolasjon uten standardverdi"]]],
      [`      ${FLAG}: "\${${FLAG}?m}"`, [[1, "", "interpolasjon uten standardverdi"]]],
      [`      ${FLAG}: "\${${FLAG}}"`, [[1, "", "interpolasjon uten standardverdi"]]],
      [`      ${FLAG}: "\${${FLAG}:-}"`, [[1, "", "interpolasjon"]]],
      [`      ${FLAG}: $${FLAG}`, [[1, "", "referanse uten standardverdi"]]],
      [`      ${FLAG}: "$${FLAG}"`, [[1, "", "referanse uten standardverdi"]]],
      [`      ${FLAG}: "\${${FLAG}:-a\${B}}"`, [[1, "?", "interpolasjon med sammensatt standardverdi", true]]],
      [`      ${FLAG}: "\${${FLAG}:-\${B:-{x}}}"`, [[1, "?", "interpolasjon med sammensatt standardverdi", true]]],
      [`      ${FLAG}: "\${${FLAG}`, [[1, "?", NOT_SIMPLE, true]]],
      [`      ${FLAG}: "\${${FLAG}:-x"`, [[1, "?", COMPOSITE, true]]],
      [`      ${FLAG}: "\${OTHER}"`, [[1, "?", COMPOSITE, true]]],
      [`      ${FLAG}: "$${FLAG}x"`, [[1, "?", COMPOSITE, true]]],
      [`      ${FLAG}: 'on'`, [[1, "on", "bokstavelig verdi"]]],
      [`      ${FLAG}: on`, [[1, "on", "bokstavelig verdi"]]],
      [`      ${FLAG}: ""`, [[1, "", "bokstavelig verdi"]]],
      [`      ${FLAG}: ~`, [[1, "~", "bokstavelig verdi"]]],
      [`      ${FLAG}: 'a\\'b'`, [[1, "a\\'b", "bokstavelig verdi"]]],
      [`      ${FLAG}: "a\\"b"`, [[1, 'a\\"b', "bokstavelig verdi"]]],
      [`      ${FLAG}:`, [[1, "?", "nøkkelen har ingen verdi", true]]],
      [`      ${FLAG}:\n`, [[1, "?", "nøkkelen har ingen verdi", true]]],
      [`      ${FLAG}:\n      OTHER: x`, [[1, "?", "nøkkelen har ingen verdi på samme linje (neste linje er en ny nøkkel)", true]]],
      [`      ${FLAG}:\n        - a`, [[1, "?", "nøkkelen har ingen verdi på samme linje (listeelement)", true]]],
      [`      ${FLAG}:\n        true`, [[1, "true", "bokstavelig verdi"]]],
      [`      ${FLAG}: "unterminated`, [[1, "?", NOT_SIMPLE, true]]],
      [`      ${FLAG}: "multi\nline"`, [[1, "?", NOT_SIMPLE, true]]],
      [`      - ${FLAG}=on`, [[1, "on", "bokstavelig verdi"]]],
      [`      - "${FLAG}=on"`, [[1, "on", "bokstavelig verdi"]]],
      [`      - '${FLAG}=on'`, [[1, "on", "bokstavelig verdi"]]],
      [`      - '${FLAG}=on`, [[1, "?", "tilordning i en anførselsstreng som ikke kan leses", true]]],
      [`      - ${FLAG}`, []],
      [`      - "${FLAG}"`, []],
      [`      other: ${FLAG}`, []],
      [`      X${FLAG}: on`, []],
      [`    environment: { ${FLAG}: on, B: 1 }`, [[1, "on", "bokstavelig verdi"]]],
      [`    environment: { B: 1, ${FLAG}: on }`, [[1, "on", "bokstavelig verdi"]]],
      [`    environment: { ${FLAG}: "a, b", B: 1 }`, [[1, "a, b", "bokstavelig verdi"]]],
      [`    environment: [ ${FLAG}=on, B=1 ]`, [[1, "on", "bokstavelig verdi"]]],
      [`    environment: [ ${FLAG} ]`, []],
      [`      ${FLAG} : on`, [[1, "on", "bokstavelig verdi"]]],
      [`      ${FLAG}:on`, [[1, "on", "bokstavelig verdi"]]],
      [`      ${FLAG}::on`, [[1, "?", NOT_READABLE, true]]],
      [`      ${FLAG}-x: on`, [[1, "?", NOT_READABLE, true]]],
      [`      ${FLAG}: &a on`, [[1, "?", NOT_SIMPLE, true]]],
      [`      ${FLAG}: *a`, [[1, "?", NOT_SIMPLE, true]]],
      [`      ${FLAG}: !!str on`, [[1, "?", NOT_SIMPLE, true]]],
      [`      ${FLAG}: |\n        on`, [[1, "?", NOT_SIMPLE, true]]],
      [`      ${FLAG}: on\n      ${FLAG}: off`, [[1, "on", "bokstavelig verdi"], [2, "off", "bokstavelig verdi"]]],
      [`      ${FLAG}: on # ${FLAG}: off`, [[1, "on", "bokstavelig verdi"]]],
      [`      ${FLAG}: "\${${FLAG}:-on}" # ${FLAG}`, [[1, "on", "interpolasjon"]]],
      [`      ${FLAG}: xxxxx\n      ${FLAG.toLowerCase()}: y`, [[1, "xxxxx", "bokstavelig verdi"], [2, "y", "bokstavelig verdi"]]],
      [`      "${FLAG}": "on"`, [[1, "on", "bokstavelig verdi"]]],
      [`      '${FLAG}': on`, [[1, "on", "bokstavelig verdi"]]],
      [`      ${FLAG}: "\\\\"`, [[1, "\\\\", "bokstavelig verdi"]]],
      [`    environment: { ${FLAG}: , B: 1 }`, [[1, "", "bokstavelig verdi"]]],
      [`    environment: { B: "a}b", ${FLAG}: on }`, [[1, "on", "bokstavelig verdi"]]],
      [`    environment: { B: 'a]b', ${FLAG}: on }`, [[1, "on", "bokstavelig verdi"]]],
      [`    environment: { B: "a\\"}", ${FLAG}: on }`, [[1, "on", "bokstavelig verdi"]]],
      [`    environment: { B: 'a\\'}', ${FLAG}: on }`, [[1, "on", "bokstavelig verdi"]]],
      [`    environment: { B: { C: 1 }, ${FLAG}: on }`, [[1, "on", "bokstavelig verdi"]]],
      [`    x: { B: 1 }, ${FLAG}: on`, [[1, "on", "bokstavelig verdi"]]],
      [`      ${FLAG}:\n        on now`, [[1, "on now", "bokstavelig verdi"]]],
      [`      ${FLAG}:\n        -x`, [[1, "-x", "bokstavelig verdi"]]],
      [`      ${FLAG}:\n        - x`, [[1, "?", "nøkkelen har ingen verdi på samme linje (listeelement)", true]]],
      [`      ${FLAG}:\n        -\n`, [[1, "?", "nøkkelen har ingen verdi på samme linje (listeelement)", true]]],
      [`    environment: [${FLAG}, OTHER]`, []],
      [`      - ${FLAG}\n      - OTHER`, []],
      [`      - ${FLAG} # kommentar`, []],
      [`      ${FLAG}: "off"${FLAG}: on`, [[1, "off", "bokstavelig verdi"], [1, "on", "bokstavelig verdi"]]],
      [`    a: "x", b: { ${FLAG}: on, C: 1 }`, [[1, "on", "bokstavelig verdi"]]],
      [`    x: { B: 1 } ${FLAG}: on, off`, [[1, "on, off", "bokstavelig verdi"]]],
      [`    x: [1] ${FLAG}: on, off`, [[1, "on, off", "bokstavelig verdi"]]],
      [`    x: { B: 1 }, ${FLAG}: on, off`, [[1, "on, off", "bokstavelig verdi"]]]
    ];
    for (const [text, expected] of table) expect(rowsOf(composeAssignments, text), JSON.stringify(text)).toEqual(expected);
  });
  it(".env.example: tilordning, eksport, kommentert eksempel (fila kopieres til .env), interpolasjon og sitert verdi gir nøyaktig (linje, verdi, form); prosa som bare nevner flagget gir ingenting", () => {
    const table: Array<[string, Row[]]> = [
      [`${FLAG}=true`, [[1, "true", "tilordning"]]],
      [`${FLAG}="true" # c`, [[1, "true", "tilordning"]]],
      [`${FLAG}=true # c`, [[1, "true", "tilordning"]]],
      [`${FLAG}=`, [[1, "", "tilordning"]]],
      [`${FLAG}`, []],
      [`export ${FLAG}=1`, [[1, "1", "tilordning"]]],
      [`#${FLAG}=1`, [[1, "1", "kommentert eksempel"]]],
      [`# ${FLAG}=1`, [[1, "1", "kommentert eksempel"]]],
      [`# export ${FLAG}=1`, [[1, "1", "kommentert eksempel"]]],
      [`# note about ${FLAG}=1`, []],
      [`${FLAG}=\${${FLAG}:-on}`, [[1, "on", "interpolasjon"]]],
      [`${FLAG}='a b'`, [[1, "a b", "tilordning"]]],
      [`${FLAG}="a\nb"`, [[1, "?", NOT_SIMPLE, true]]],
      [`${FLAG}=on\n${FLAG}=off`, [[1, "on", "tilordning"], [2, "off", "tilordning"]]],
      [`${FLAG} = on`, [[1, "on", "tilordning"]]],
      [`  ${FLAG}=on`, [[1, "on", "tilordning"]]],
      [`OTHER=$${FLAG}`, []],
      [`OTHER=\${${FLAG}:-a}`, [[1, "a", "interpolasjon"]]],
      [`OTHER=\${${FLAG}:-a\${B}}`, [[1, "?", "interpolasjon med sammensatt standardverdi", true]]],
      [`OTHER=\${${FLAG}:-a\`b}`, [[1, "?", "interpolasjon med sammensatt standardverdi", true]]]
    ];
    for (const [text, expected] of table) expect(rowsOf(envExampleAssignments, text), JSON.stringify(text)).toEqual(expected);
  });
  it("service-env: standardverdi i kode, sammenligninger, objekt-verdier (tekst, tall, boolsk, null), navnelister og uttrykk gir nøyaktig (linje, verdi, form)", () => {
    const table: Array<[string, Row[]]> = [
      [`const a = process.env.${FLAG};`, []],
      [`const a = process.env.${FLAG} ?? "off";`, [[1, "off", "standardverdi i kode"]]],
      [`const a = process.env.${FLAG} ?? 'on';`, [[1, "on", "standardverdi i kode"]]],
      [`const a = process.env.${FLAG} ?? \`on\`;`, [[1, "on", "standardverdi i kode"]]],
      [`const a = process.env.${FLAG} || false;`, [[1, "false", "standardverdi i kode"]]],
      [`const a = process.env.${FLAG} ||= "x";`, [[1, "x", "standardverdi i kode"]]],
      [`const a = process.env.${FLAG} ??= "x";`, [[1, "x", "standardverdi i kode"]]],
      [`const a = process.env.${FLAG} === "true";`, []],
      [`const a = process.env.${FLAG} == "true";`, []],
      [`const a = process.env.${FLAG} === "false";`, [[1, "?", "sammenligning (===) med en AV-verdi er tvetydig", true]]],
      [`const a = process.env.${FLAG} == "false";`, [[1, "?", "sammenligning (==) med en AV-verdi er tvetydig", true]]],
      [`${FLAG}: "on"`, [[1, "on", "bokstavelig verdi"]]],
      [`const a = { \`${FLAG}\`: "on" };`, [[1, "on", "bokstavelig verdi"]]],
      [`const a = { ${FLAG} };`, []],
      [`${FLAG};`, []],
      [`foo(${FLAG}, 1);`, []],
      [`const a = [${FLAG}];`, []],
      [`const a = process.env.${FLAG} ?? "off"`, [[1, "off", "standardverdi i kode"]]],
      [`const a = { ${FLAG}: "off" }`, [[1, "off", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: true + x };`, [[1, "?", NOT_SIMPLE, true]]],
      [`const a = { ${FLAG}: 1 || y };`, [[1, "?", NOT_SIMPLE, true]]],
      [`const a = { ${FLAG}: 1 }`, [[1, "1", "bokstavelig verdi"]]],
      [`${FLAG}: 1`, [[1, "1", "bokstavelig verdi"]]],
      [`${FLAG}: null`, [[1, "null", "bokstavelig verdi"]]],
      [`const a = process.env.${FLAG} !== "true";`, [[1, "?", "sammenligning (!==) er PÅ som standard", true]]],
      [`const a = process.env.${FLAG} !== "false";`, [[1, "?", "sammenligning (!==) er PÅ som standard", true]]],
      [`const a = process.env.${FLAG} != "false";`, [[1, "?", "sammenligning (!=) er PÅ som standard", true]]],
      [`const a = process.env.${FLAG} === foo();`, [[1, "?", "sammenligning med et uttrykk", true]]],
      [`const a = process.env["${FLAG}"];`, []],
      [`const a = process.env['${FLAG}'];`, []],
      [`const a = { ${FLAG}: "on" };`, [[1, "on", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: 1 };`, [[1, "1", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: true };`, [[1, "true", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: -1 };`, [[1, "-1", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: 0.5 };`, [[1, "0.5", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: null };`, [[1, "null", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: undefined };`, [[1, "undefined", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: "off"\n};`, [[1, "off", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}:\n  "on" };`, [[1, "on", "bokstavelig verdi"]]],
      [`const a = { ${FLAG}: foo() };`, [[1, "?", NOT_SIMPLE, true]]],
      [`const a = { ${FLAG}: "on" + x };`, [[1, "?", NOT_SIMPLE, true]]],
      [`const a = { ${FLAG}: \`a\${x}\` };`, [[1, "?", NOT_SIMPLE, true]]],
      [`const a = { [${FLAG}]: 1 };`, []],
      [`const a = ["${FLAG}"];`, []],
      [`const a = ["${FLAG}", ];`, []],
      [`foo("${FLAG}");`, []],
      [`foo(${FLAG});`, []],
      [`x.${FLAG}(1);`, [[1, "?", NOT_READABLE, true]]],
      [`const a = process.env.${FLAG} ? 1 : 2;`, [[1, "?", NOT_READABLE, true]]],
      [`const a = \`\${process.env.${FLAG}}\`;`, []]
    ];
    for (const [text, expected] of table) expect(rowsOf(serviceEnvAssignments, text), JSON.stringify(text)).toEqual(expected);
  });
});

describe("jxActivationVerdict: svarer ALLTID activation_decision false, og viser hva som mangler", () => {
  const allPass = (ph: string): Record<string, JxPortStatusEntry> => Object.fromEntries((activation.phases[ph]?.activation_requires ?? []).map((g) => [g, "PASS"]));
  const gated = PHASE_IDS.filter((ph) => (activation.phases[ph]?.activation_requires ?? []).length > 0);

  it("selv med ALLE porter PASS er svaret «klar for eierens D-beslutning», aldri aktiver (alle åtte faser med porter)", () => {
    expect(gated).toHaveLength(8);
    for (const ph of gated) {
      const v = jxActivationVerdict(ph, allPass(ph), activation);
      expect(v.activation_decision, ph).toBe(false);
      expect(v.owner_decision_required, ph).toBe(true);
      expect(v.ready_for_owner_decision, ph).toBe(true);
      expect(v.missing, ph).toEqual([]);
      expect(v.message_no, ph).toContain("Klar for eierens D-beslutning (ingenting er aktivert)");
      expect(v.met, ph).toEqual(activation.phases[ph]?.activation_requires);
    }
  });
  it("hver enkelt port teller: fjernes eller settes en port til OPEN, FAIL, ukjent, pass-med-små-bokstaver eller svak evidens, er fasen ikke klar og porten står i listen", () => {
    for (const ph of gated) {
      for (const gate of activation.phases[ph]?.activation_requires ?? []) {
        const variants: Array<[string, JxPortStatusEntry | undefined]> = [["OPEN", "OPEN"], ["FAIL", "FAIL"], ["fjernet", undefined], ["pass", "pass"], ["ok", "OK"], ["true", true as unknown as string], ["svak", { status: "PASS", weak_evidence: true }], ["tom", ""], ["objekt uten status", {} as unknown as string]];
        for (const [name, value] of variants) {
          const table = { ...allPass(ph) } as Record<string, JxPortStatusEntry>;
          if (value === undefined) delete table[gate];
          else table[gate] = value;
          const v = jxActivationVerdict(ph, table, activation);
          expect(v.activation_decision, `${ph} ${gate} ${name}`).toBe(false);
          expect(v.ready_for_owner_decision, `${ph} ${gate} ${name}`).toBe(false);
          expect(v.missing.map((m) => m.id), `${ph} ${gate} ${name}`).toEqual([gate]);
          expect(v.message_no, `${ph} ${gate} ${name}`).toContain(`Mangler ${gate}`);
        }
      }
    }
  });
  it("status på manglende port: OPEN og FAIL er kjente, alt ukjent er unknown=true (aldri oppfylt), svak PASS har egen status", () => {
    const req = activation.phases["JX3"]?.activation_requires ?? [];
    const table: Record<string, JxPortStatusEntry> = { [req[0] as string]: "OPEN", [req[1] as string]: "FAIL", [req[2] as string]: { status: "PASS", weak_evidence: true } };
    const v = jxActivationVerdict("JX3", table, activation);
    const by = Object.fromEntries(v.missing.map((m) => [m.id, m]));
    expect(by[req[0] as string]).toMatchObject({ status: "OPEN", unknown: false });
    expect(by[req[1] as string]).toMatchObject({ status: "FAIL", unknown: false });
    expect(by[req[2] as string]).toMatchObject({ status: "PASS_SVAK_EVIDENS", unknown: false });
    expect(by[req[3] as string]).toMatchObject({ status: "UNKNOWN", unknown: true });
    expect(v.met).toEqual([]);
  });
  it("faser uten porter (JX0 har ingen flagg) er aldri «klare»; ukjent fase og ugyldig portstatus gir aldri klar, og aktivering er alltid false", () => {
    const v0 = jxActivationVerdict("JX0", {}, activation);
    expect(v0.ready_for_owner_decision).toBe(false);
    expect(v0.activation_decision).toBe(false);
    expect(v0.message_no).toContain("ingenting å aktivere");
    for (const ph of ["JX9", "", "jx1", "__proto__", "constructor", "toString"]) {
      const v = jxActivationVerdict(ph, { G01: "PASS" }, activation);
      expect(v.activation_decision, ph).toBe(false);
      expect(v.ready_for_owner_decision, ph).toBe(false);
      expect(v.missing[0]?.unknown, ph).toBe(true);
    }
    for (const bad of [null, undefined, "PASS", 7, ["PASS"]]) {
      const v = jxActivationVerdict("JX1", bad as unknown as Record<string, string>, activation);
      expect(v.ready_for_owner_decision).toBe(false);
      expect(v.activation_decision).toBe(false);
      expect(v.missing.length).toBe(activation.phases["JX1"]?.activation_requires.length);
    }
    const proto = jxActivationVerdict("JX1", JSON.parse('{"__proto__": {"G01": "PASS"}}') as Record<string, string>, activation);
    expect(proto.ready_for_owner_decision).toBe(false);
  });
  it("tabelloppslaget leser kun EGNE egenskaper på en vanlig tabell: en forurenset Object.prototype eller en matrise med egne egenskaper gir aldri PASS (hasOwnProperty, ikke «in»; en matrise er ikke en tabell)", () => {
    const withInheritedPass = (ph: string, ids: readonly string[]): ReturnType<typeof jxActivationVerdict> => {
      const proto = Object.prototype as unknown as Record<string, unknown>;
      for (const g of ids) Object.defineProperty(proto, g, { value: "PASS", configurable: true, enumerable: false, writable: true });
      try {
        return jxActivationVerdict(ph, {}, activation);
      } finally {
        for (const g of ids) delete proto[g];
      }
    };
    for (const ph of gated) {
      const ids = activation.phases[ph]?.activation_requires ?? [];
      const inherited = withInheritedPass(ph, ids);
      expect(inherited.ready_for_owner_decision, ph).toBe(false);
      expect(inherited.met, ph).toEqual([]);
      expect(inherited.missing.map((m) => m.id), ph).toEqual(ids);
      const fromArray = jxActivationVerdict(ph, Object.assign([], allPass(ph)) as unknown as Record<string, JxPortStatusEntry>, activation);
      expect(fromArray.ready_for_owner_decision, ph).toBe(false);
      expect(fromArray.met, ph).toEqual([]);
      expect(fromArray.missing.map((m) => m.id), ph).toEqual(ids);
    }
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "G01")).toBe(false);
  });
  it("hver port-oppføring leses strengt: null, matrise (også med egen status-egenskap), tall og boolsk er ukjent (aldri PASS, aldri et kast), og svak evidens hører bare til PASS", () => {
    const ph = "JX3";
    const gate = (activation.phases[ph]?.activation_requires ?? [])[0] as string;
    const missingFor = (entry: unknown) => jxActivationVerdict(ph, { ...allPass(ph), [gate]: entry as JxPortStatusEntry }, activation).missing.find((m) => m.id === gate);
    const entries: Array<[string, unknown]> = [["null", null], ["matrise", ["PASS"]], ["matrise med status", Object.assign([], { status: "PASS" })], ["tall", 7], ["boolsk", true]];
    for (const [name, entry] of entries) expect(missingFor(entry), name).toMatchObject({ status: "UNKNOWN", unknown: true });
    // svak evidens er en egenskap ved PASS: en annen status med weak_evidence beholder sin egen status
    expect(missingFor({ status: "FAIL", weak_evidence: true })).toMatchObject({ status: "FAIL", unknown: false });
    expect(missingFor({ status: "OPEN", weak_evidence: true })).toMatchObject({ status: "OPEN", unknown: false });
    expect(missingFor({ status: "PASS", weak_evidence: true })).toMatchObject({ status: "PASS_SVAK_EVIDENS", unknown: false });
    expect(missingFor({ status: "FAIL" })).toMatchObject({ status: "FAIL", unknown: false });
    expect(missingFor({ status: "PASS" })).toBeUndefined();
  });
  it("verdiktet endrer ikke inndata og er deterministisk", () => {
    const table = allPass("JX3");
    const before = JSON.stringify(table);
    const a = jxActivationVerdict("JX3", table, activation);
    const b = jxActivationVerdict("JX3", table, activation);
    expect(JSON.stringify(table)).toBe(before);
    expect(a).toEqual(b);
  });
});

describe("jxActivationVerdict mot de virkelige portene i programindeksen", () => {
  function effectiveStatuses(): Record<string, JxPortStatusEntry> {
    const data = loadProgramData(ROOT);
    const ctx = makeGateContext(data.components, makeFileReader(ROOT));
    const gate = new Map<string, string>();
    const out: Record<string, JxPortStatusEntry> = {};
    for (const g of data.gates) {
      const e = evaluateGate(g, ctx);
      gate.set(g.id, e.effective);
      out[g.id] = { status: e.effective, weak_evidence: e.effective === "PASS" && gateWeaknesses(g, ctx).length > 0 };
    }
    const orl = new Map<string, string>();
    for (const o of [...data.orls].sort((a, b) => a.level - b.level)) {
      const e = evaluateOrl(o, ctx, (id) => (gate.get(id) as "OPEN" | "PASS" | "FAIL" | undefined) ?? "OPEN", (id) => (orl.get(id) as "OPEN" | "PASS" | "FAIL" | undefined) ?? "OPEN");
      orl.set(o.id, e.effective);
      out[o.id] = { status: e.effective, weak_evidence: e.effective === "PASS" && gateWeaknesses(o, ctx).length > 0 };
    }
    return out;
  }
  it("alle 17 porter og 6 nivåer har en effektiv status; ingen fase er noen gang aktivert av kode; faser med HF1-DoD-punkter kan aldri bli klare av indeksen alene", () => {
    const table = effectiveStatuses();
    expect(Object.keys(table)).toHaveLength(23);
    for (const ph of PHASE_IDS) {
      const v = jxActivationVerdict(ph, table, activation);
      expect(v.activation_decision, ph).toBe(false);
      const req = activation.phases[ph]?.activation_requires ?? [];
      if (req.some((g) => g.startsWith("HF1-DOD-"))) expect(v.ready_for_owner_decision, `${ph}: HF1-DoD-punkter har ingen maskinlesbar status`).toBe(false);
      const effective = (g: string): string => {
        const e = table[g];
        return typeof e === "string" ? e : e === undefined ? "UNKNOWN" : e.weak_evidence === true ? "SVAK" : e.status;
      };
      expect(v.ready_for_owner_decision, ph).toBe(req.length > 0 && req.every((g) => effective(g) === "PASS"));
      expect(v.met.concat(v.missing.map((m) => m.id)).sort(), ph).toEqual([...req].sort());
    }
  });
});
