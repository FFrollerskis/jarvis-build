import { readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error - .mjs uten typer
import * as serviceEnvModule from "../../../infra/local/service-env.mjs";
import {
  COMPOSE_FILE_RE,
  DECLARED_LEARNING_FLAGS,
  declaredFlagLineViolations,
  declaredFlagsIn,
  LEARNING_FLAG_NAME,
  LEARNING_FLAG_NAME_ANY_CASE,
  LEARNING_FLAG_PREFIXES,
  OFF_VALUES,
  blankJsComments,
  blankYamlComments,
  discoverLearningFlags,
  evaluatedServiceEnvViolations,
  flagAssignments,
  isOffValue,
  learningFlagAssignments,
  learningFlagViolations,
  loadFlagSources,
  normalizeNewlines,
  onViolations,
  type SourceFile,
  type SourceKind
} from "./fixtures/wpci0-flag-scan.ts";

/**
 * WP-CI0 K6 (F1, H6-CI41): SELVTESTER av flagg-skanneren, per klasse, på JX0-nivå. Hver klasse har (1) syntetiske BRUDD som skanneren må felle, (2) en POSITIV KONTROLL (AV-former og andre navn som den ikke skal felle), og (3) «ikke-tom»-gulv på de virkelige filene.
 * Den FINE skanneren skal stå alene: `wpci0-phases.test.ts` har i tillegg en GROV navnetest (ingen forekomst av navnene i det hele tatt), men reviewerens funn var at syv av ti ekte-fil-mutanter bare ble drept av den. Siste blokk her injiserer de samme brudd i de VIRKELIGE filene
 * og viser at skanneren alene feller dem (og at de urørte filene, også med CRLF-linjeskift, er rene).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const NAME ="JARVIS_LEARNING_CAPTURE_ENABLED";
const NAMES = [NAME, "JARVIS_RELATIONAL_LEARNING_ENABLED", "JARVIS_CI_PHASE"];
/** `${NAVN...}`: bygges slik for å unngå escape-rot i malstrenger. */
const ref = (name: string, rest = ""): string => `\${${name}${rest}}`;

const violationsOf = (kind: SourceKind, text: string, label = `${kind}.x`): string[] => learningFlagViolations([{ label, kind, text }]);
const flagged = (kind: SourceKind, text: string): boolean => violationsOf(kind, text).length > 0;
const mustFlag = (kind: SourceKind, cases: Record<string, string>): void => {
  for (const [label, text] of Object.entries(cases)) expect(violationsOf(kind, text).length, `${kind}: ${label}`).toBeGreaterThan(0);
};
const mustPass = (kind: SourceKind, cases: Record<string, string>): void => {
  for (const [label, text] of Object.entries(cases)) expect(violationsOf(kind, text), `${kind}: ${label}`).toEqual([]);
};
const composeAt = (line: string, eol = "\n"): string => ["services:", "  api:", "    environment:", line].join(eol) + eol;

describe("navn og verdier: prefiksene, kanonisk navn og AV-verdiene (alt annet er PÅ)", () => {
  it("de tre prefiksene er pinnet, og det kanoniske navnet er presist (store bokstaver, prefiks + understrek + hale)", () => {
    expect([...LEARNING_FLAG_PREFIXES]).toEqual(["JARVIS_LEARNING", "JARVIS_RELATIONAL_LEARNING", "JARVIS_CI"]);
    for (const ok of ["JARVIS_LEARNING_A", "JARVIS_RELATIONAL_LEARNING_ENABLED", "JARVIS_CI_X1"]) {
      expect(LEARNING_FLAG_NAME.test(ok), ok).toBe(true);
      expect(LEARNING_FLAG_NAME_ANY_CASE.test(ok), ok).toBe(true);
    }
    for (const bad of ["JARVIS_LEARNING", "JARVIS_LEARNING_", "JARVIS_CI", "JARVIS_CIX_Y", "JARVIS_LEARNING_a", "XJARVIS_LEARNING_A", "JARVIS_LEARNING_A\n", "JARVIS_LEARN_X", "JARVIS_CITY"]) expect(LEARNING_FLAG_NAME.test(bad), JSON.stringify(bad)).toBe(false);
    // Skanningen er uavhengig av store/små bokstaver (en Windows-vert slår opp variabler uten å skille dem): den ytre mønsteret godtar små bokstaver.
    for (const lower of ["jarvis_learning_a", "Jarvis_Ci_x"]) expect(LEARNING_FLAG_NAME_ANY_CASE.test(lower), lower).toBe(true);
    for (const bad of ["JARVIS_LEARNINGX_Y", "JARVIS_CITY", "JARVIS_CI", "jarvis_learning", "JARVIS_EV_X"]) expect(LEARNING_FLAG_NAME_ANY_CASE.test(bad), bad).toBe(false);
  });

  it("AV er nøyaktig tom, off, false, 0, no og disabled (uavhengig av store/små bokstaver og omkringliggende blanke); ALT annet er PÅ, også enforce, observe, auto, yes, enabled og vilkårlige tall og ord", () => {
    expect([...OFF_VALUES].sort()).toEqual(["", "0", "disabled", "false", "no", "off"]);
    for (const off of ["", "off", "OFF", "false", "False", "0", "no", "NO", "disabled", "Disabled", " off ", "\toff\t"]) expect(isOffValue(off), JSON.stringify(off)).toBe(true);
    for (const on of ["on", "ON", "true", "TRUE", "1", "yes", "enabled", "enable", "y", "enforce", "observe", "auto", "shadow", "live", "active", "all", "2", "00", "truee", "ontario", "off!", "false;", "-1", "x"]) expect(isOffValue(on), on).toBe(false);
  });

  it("onViolations: en PÅ-verdi, en ukjent form og en dynamisk flaggnavn-bygging gir hver ett funn med kilde og linje; AV gir ingen", () => {
    const mk = (over: object) => ({ source: "s.yml", line: 3, flag: NAME, value: "on", form: "bokstavelig verdi", ...over });
    expect(onViolations([mk({})])).toEqual([expect.stringContaining("s.yml:3: " + NAME)]);
    expect(onViolations([mk({ value: "off" })])).toEqual([]);
    expect(onViolations([mk({ value: "?", unknown: true, form: "flow" })])).toEqual([expect.stringContaining("ikke kan lese som AV")]);
    expect(onViolations([mk({ value: "enforce" })])[0]).toContain("«enforce»");
    expect(onViolations([])).toEqual([]);
  });

  it("linjeskift normaliseres: CRLF, CR, U+2028 og U+2029 blir ett linjeskift (og tekst uten dem er uendret)", () => {
    expect(normalizeNewlines("a\r\nb\rc\nd" + String.fromCodePoint(0x2028) + "e" + String.fromCodePoint(0x2029) + "f")).toBe("a\nb\nc\nd\ne\nf");
    expect(normalizeNewlines("ren tekst")).toBe("ren tekst");
  });
});

describe("compose: PÅ-former i alle varianter feller; AV-former og andre navn gjør det ikke (positiv kontroll per klasse)", () => {
  it("klasse 1: bokstavelige verdier som mapping og som listeform, for alle tre prefiksene og i alle skrivemåter av PÅ (også enforce, observe, auto, yes, tall)", () => {
    const on = ["true", '"true"', "'true'", "1", '"1"', "on", "On", '"ON"', "yes", "TRUE", "enabled", "enforce", "observe", "auto", "2", "shadow", "live", "active", "all"];
    for (const name of NAMES) {
      for (const value of on) {
        expect(flagged("compose", composeAt(`      ${name}: ${value}`)), `${name}: ${value}`).toBe(true);
        expect(flagged("compose", composeAt(`      - ${name}=${value.replace(/^["']|["']$/g, "")}`)), `liste ${name}=${value}`).toBe(true);
      }
    }
    for (const off of ["false", "0", "off", '""', "''", "no", "disabled", "OFF", "False", '"Disabled"']) expect(violationsOf("compose", composeAt(`      ${NAME}: ${off}`)), off).toEqual([]);
  });

  it("klasse 2: interpolasjon med PÅ-standard (:-, -, :=, =), også uten anførselstegn; tom, off, false, 0, disabled og ingen standard er AV", () => {
    for (const value of ["true", "on", "1", "yes", "enabled", "enforce", "observe", "ON"]) {
      expect(flagged("compose", composeAt(`      ${NAME}: "${ref(NAME, `:-${value}`)}"`)), `:- ${value}`).toBe(true);
      expect(flagged("compose", composeAt(`      ${NAME}: "${ref(NAME, `-${value}`)}"`)), `- ${value}`).toBe(true);
      expect(flagged("compose", composeAt(`      ${NAME}: "${ref(NAME, `:=${value}`)}"`)), `:= ${value}`).toBe(true);
      expect(flagged("compose", composeAt(`      - ${NAME}=${ref(NAME, `:-${value}`)}`)), `liste :- ${value}`).toBe(true);
    }
    expect(flagged("compose", composeAt(`      ${NAME}: ${ref(NAME, "-on")}`))).toBe(true);
    // Nøkkelen og interpolasjonen av samme flagg er ÉN forekomst (ikke to funn).
    expect(violationsOf("compose", composeAt(`      ${NAME}: "${ref(NAME, ":-true")}"`))).toHaveLength(1);
    expect(violationsOf("compose", composeAt(`      - ${NAME}=${ref(NAME, ":-yes")}`))).toHaveLength(1);
    for (const off of ["", ":-", ":-off", ":-false", ":-0", ":-disabled", ":-no", ":-OFF"]) expect(violationsOf("compose", composeAt(`      ${NAME}: "${ref(NAME, off)}"`)), `AV ${off}`).toEqual([]);
    expect(violationsOf("compose", composeAt(`      - ${NAME}`))).toEqual([]);
    expect(violationsOf("compose", composeAt(`      - ${NAME}=`))).toEqual([]);
    expect(violationsOf("compose", composeAt(`      - ${NAME}=off`))).toEqual([]);
    expect(violationsOf("compose", composeAt(`      ${NAME}: "${ref(NAME, ":?må settes")}"`))).toEqual([]);
  });

  it("klasse 3 (CRLF): alle former med Windows-linjeskift feller likt som med LF, og AV med CRLF gir ingen falske funn (reviewerens CRLF-blindsone)", () => {
    for (const eol of ["\r\n", "\r"]) {
      mustFlag("compose", {
        [`CRLF mapping (${JSON.stringify(eol)})`]: composeAt(`      ${NAME}: true`, eol),
        "CRLF sitert": composeAt(`      ${NAME}: "true"`, eol),
        "CRLF liste": composeAt(`      - ${NAME}=true`, eol),
        "CRLF interpolasjon": composeAt(`      ${NAME}: "${ref(NAME, ":-true")}"`, eol),
        "CRLF flerlinjeverdi": composeAt(`      ${NAME}:${eol}        true`, eol)
      });
      mustPass("compose", {
        "CRLF AV": composeAt(`      ${NAME}: "${ref(NAME, ":-off")}"`, eol),
        "CRLF tom": composeAt(`      ${NAME}: ""`, eol),
        "CRLF pass-through": composeAt(`      - ${NAME}`, eol),
        "CRLF kommentar": composeAt(`      # ${NAME}: true`, eol)
      });
    }
    expect(violationsOf("compose", composeAt(`      ${NAME}: true`, "\r\n"))[0]).toContain("compose.x:4:");
    const unicodeBreak = composeAt(`      ${NAME}: on`, String.fromCodePoint(0x2028));
    expect(flagged("compose", unicodeBreak)).toBe(true);
  });

  it("klasse 4 (flow-stil): flow-mapping, flow-liste, listeelement med flow-mapping og flow med flere nøkler feller", () => {
    mustFlag("compose", {
      "flow mapping": `services:\n  api:\n    environment: { ${NAME}: "true" }\n`,
      "flow mapping uten anførsel": `services:\n  api:\n    environment: { OTHER: 1, ${NAME}: true }\n`,
      "flow mapping to nøkler": `services:\n  api:\n    environment: { ${NAME}: "true", OTHER: "1" }\n`,
      "flow mapping indre": composeAt(`      X_LEARN: { ${NAME}: "true" }`),
      "flow liste": `services:\n  api:\n    environment: [ "${NAME}=true" ]\n`,
      "flow liste enkel": `services:\n  api:\n    environment: ['${NAME}=on']\n`,
      "listeelement med flow-mapping": `services:\n  api:\n    environment:\n      - { ${NAME}: true }\n`,
      "flow med enforce": `services:\n  api:\n    environment: { ${NAME}: enforce }\n`
    });
    mustPass("compose", {
      "flow AV": `services:\n  api:\n    environment: { ${NAME}: "off", OTHER: "1" }\n`,
      "flow AV uten anførsel": `services:\n  api:\n    environment: { ${NAME}: off, OTHER: 1 }\n`,
      "flow AV midt i": `services:\n  api:\n    environment: { A: 1, ${NAME}: false, B: 2 }\n`,
      "flow liste AV": `services:\n  api:\n    environment: [ "${NAME}=false" ]\n`,
      "flow navn uten verdi": `services:\n  api:\n    environment: [ ${NAME}, OTHER ]\n`
    });
  });

  it("klasse 5 (flerlinjeverdi): nøkkelen på én linje og verdien på neste feller (vanlig, sitert og interpolasjon); en nøkkel uten verdi på samme linje der neste linje er en ny nøkkel er ukjent form", () => {
    mustFlag("compose", {
      "neste linje": composeAt(`      ${NAME}:\n        true`),
      "neste linje sitert": composeAt(`      ${NAME}:\n        "on"`),
      "neste linje interpolasjon": composeAt(`      ${NAME}:\n        "${ref(NAME, ":-true")}"`),
      "neste linje enforce": composeAt(`      ${NAME}:\n        enforce`),
      "null-verdi på slutten (compose videresender fra verten)": composeAt(`      ${NAME}:`),
      "neste linje er ny nøkkel": composeAt(`      ${NAME}:\n      OTHER: "x"`),
      "listeelement under nøkkelen": composeAt(`      ${NAME}:\n        - on`)
    });
    mustPass("compose", { "neste linje AV": composeAt(`      ${NAME}:\n        "off"`), "neste linje tom": composeAt(`      ${NAME}:\n        ""`) });
    // Formen er riktig klassifisert (ikke bare «noe feller»): en ny nøkkel eller et listeelement på neste linje er IKKE flaggets verdi.
    const formOf = (text: string): string[] => learningFlagAssignments({ label: "c.yml", kind: "compose", text }).map((a) => a.form);
    expect(formOf(composeAt(`      ${NAME}:\n      OTHER: "x"`))).toEqual([expect.stringContaining("neste linje er en ny nøkkel")]);
    expect(formOf(composeAt(`      ${NAME}:\n        - on`))).toEqual([expect.stringContaining("listeelement")]);
    expect(formOf(composeAt(`      ${NAME}:\n        true`))).toEqual(["bokstavelig verdi"]);
    expect(formOf(composeAt(`      ${NAME}:`))).toEqual([expect.stringContaining("ingen verdi")]);
  });

  it("klasse 6 (nøstet og sammensatt): nøstet standardverdi, en annen variabel, sammensatt verdi, blokk-skalar, anker, alias, tagg, to på samme linje og verdi i kommentar-lignende tekst feller; # inni anførselstegn er ikke en kommentar", () => {
    mustFlag("compose", {
      "nøstet standard": composeAt(`      ${NAME}: "${ref(NAME, `:-${ref("ON", ":-true")}`)}"`),
      "nøstet standard AV ytre": composeAt(`      ${NAME}: "${ref(NAME, `:-${ref("ON", ":-off")}`)}"`),
      "annen variabel": composeAt(`      ${NAME}: "${ref("OTHER", ":-true")}"`),
      "annen variabel uten standard": composeAt(`      ${NAME}: "${ref("OTHER")}"`),
      "annen variabel med AV-standard": composeAt(`      ${NAME}: "${ref("OTHER", ":-off")}"`),
      "ren referanse til annen variabel": composeAt(`      ${NAME}: $OTHER`),
      sammensatt: composeAt(`      ${NAME}: "${ref(NAME, ":-")}${ref("OTHER")}"`),
      "verdi så kommentar": composeAt(`      ${NAME}: "true" # on`),
      "hash i anførsel": composeAt(`      ${NAME}: "true#"`),
      "sitert nøkkel": composeAt(`      "${NAME}": "true"`),
      "enkeltsitert": composeAt(`      '${NAME}': 'true'`),
      "listesitert": composeAt(`      - "${NAME}=true"`),
      "listesitert enkel": composeAt(`      - '${NAME}=on'`),
      "liste med interpolasjon": composeAt(`      - ${NAME}=${ref(NAME, ":-true")}`),
      "yaml bool": composeAt(`      ${NAME}: yes`),
      "yaml null": composeAt(`      ${NAME}: ~`),
      "foldet blokk": composeAt(`      ${NAME}: >-\n        true`),
      "literal blokk": composeAt(`      ${NAME}: |\n        on`),
      alias: composeAt(`      ${NAME}: *on_anchor`),
      anker: composeAt(`      ${NAME}: &a true`),
      tagget: composeAt(`      ${NAME}: !!str true`),
      "to på en linje": composeAt(`      A: "x" ${NAME}: "true"`),
      "etter kommentar": composeAt(`      x: y # kommentar\n      ${NAME}: "true"`),
      tabulator: composeAt(`\t\t${NAME}: "true"`),
      "tabulator etter kolon": composeAt(`      ${NAME}:\ttrue`),
      "små bokstaver": composeAt(`      ${NAME.toLowerCase()}: "true"`),
      "blandet store": composeAt(`      ${NAME.replace("CAPTURE", "Capture")}: "true"`),
      "ytre mappe spredt": `x-env: &e\n  ${NAME}: "true"\nservices:\n  api:\n    environment:\n      <<: *e\n`
    });
  });

  it("klasse 7 (listeformen med sitert helhet, FS07): - \"NAVN=verdi\" og varianter feller; AV-former i samme form og kommentarer gjør det ikke", () => {
    for (const value of ["true", "1", "on", "yes", "enforce", "ON"]) {
      expect(flagged("compose", composeAt(`      - "${NAME}=${value}"`)), `dobbel ${value}`).toBe(true);
      expect(flagged("compose", composeAt(`      - '${NAME}=${value}'`)), `enkel ${value}`).toBe(true);
    }
    for (const off of ["", "off", "false", "0", "no", "disabled"]) expect(violationsOf("compose", composeAt(`      - "${NAME}=${off}"`)), `AV ${off}`).toEqual([]);
    expect(violationsOf("compose", composeAt(`      - "${NAME}=${ref(NAME, ":-off")}"`))).toEqual([]);
    expect(flagged("compose", composeAt(`      - "${NAME}=${ref(NAME, ":-on")}"`))).toBe(true);
    expect(flagged("compose", composeAt(`      # - "${NAME}=true"`))).toBe(false);
  });

  it("klasse 8 (dynamisk flaggnavn): et prefiks uten navn (`JARVIS_LEARNING_${X}`, prefikset alene i en streng) kan ikke leses og feller; en hel kommentar gjør det ikke", () => {
    for (const prefix of LEARNING_FLAG_PREFIXES) {
      expect(flagged("compose", composeAt(`      ${prefix}_${ref("X")}: "true"`)), `${prefix}_\${X}`).toBe(true);
      expect(flagged("compose", composeAt(`      - "${prefix}_" `)), `${prefix}_ alene`).toBe(true);
    }
    const dynamic = learningFlagAssignments({ label: "c.yml", kind: "compose", text: composeAt(`      JARVIS_CI_${ref("X")}: "1"`) });
    expect(dynamic.map((a) => [a.unknown, a.line, a.form])).toEqual([[true, 4, "flaggnavnet bygges dynamisk (prefiks uten navn)"]]);
    expect(violationsOf("compose", composeAt(`      # JARVIS_CI_${ref("X")}: "1"`))).toEqual([]);
  });

  it("klasse 9 (kommentarer, andre navn og AV): kommenterte tilordninger er prosa; navn som ligner men ikke er læringsflagg er ikke flagg; pass-through og AV gir aldri funn", () => {
    mustPass("compose", {
      "kommentar": composeAt(`      # ${NAME}: "true"`),
      "kommentar uten mellomrom": composeAt(`      #${NAME}: "${ref(NAME, ":-true")}"`),
      "prosa med interpolasjon": `# slå på med ${ref(NAME, ":-1")} etter eierens D-beslutning\nservices: {}\n`,
      "kommentar etter verdi": composeAt(`      ${NAME}: "off" # ${NAME}: "true"`),
      "pass-through": composeAt(`      ${NAME}: "${ref(NAME)}"`),
      "tom standard": composeAt(`      ${NAME}: "${ref(NAME, ":-")}"`)
    });
    for (const other of ["JARVIS_LEARNINGX_Y", "JARVIS_CITY", "XJARVIS_CI_X", "JARVIS_EV_VERIFIED_GATES", "JARVIS_LEARN_X", "MY_JARVIS_CI_X", "JARVIS_CI"]) {
      expect(violationsOf("compose", composeAt(`      ${other}: "true"`)), other).toEqual([]);
    }
    // Kommentaren blir til mellomrom (posisjoner og linjeskift bevares); et # inni anførselstegn er ikke en kommentar.
    expect(blankYamlComments(`a: b # ${NAME}: true\nc: "x # y"\n`)).toBe(`a: b ${" ".repeat(2 + NAME.length + 6)}\nc: "x # y"\n`);
  });

  it("flere forekomster, flere flagg og linjenummer: hvert brudd får egen melding med riktig kilde og linje", () => {
    const text = ["services:", "  api:", "    environment:", `      ${NAME}: "true"`, "      OTHER: x", `      - JARVIS_CI_X=on`, `      JARVIS_RELATIONAL_LEARNING_Y: "${ref("JARVIS_RELATIONAL_LEARNING_Y", ":-off")}"`].join("\n");
    const v = violationsOf("compose", text, "a.yml");
    expect(v).toHaveLength(2);
    expect(v[0]).toContain(`a.yml:4: ${NAME}`);
    expect(v[1]).toContain("a.yml:6: JARVIS_CI_X");
    expect(discoverLearningFlags({ label: "a.yml", kind: "compose", text })).toEqual([NAME, "JARVIS_CI_X", "JARVIS_RELATIONAL_LEARNING_Y"].sort());
  });
});

describe(".env.example: tilordninger, kommenterte tilordninger (fila kopieres til .env) og CRLF feller; prosa, AV og andre navn gjør det ikke", () => {
  it("PÅ-verdier i alle former: vanlig, export, mellomrom rundt =, sitert, med etterfølgende kommentar, CRLF og CR; for alle tre prefiksene", () => {
    for (const name of NAMES) {
      for (const value of ["true", "1", "on", "ON", "True", '"true"', "'on'", "yes", "enforce", "observe", "auto", "enabled", "2"]) {
        expect(flagged("env-example", `${name}=${value}\n`), `${name}=${value}`).toBe(true);
        expect(flagged("env-example", `export ${name}=${value}\n`), `export ${value}`).toBe(true);
        expect(flagged("env-example", `${name} = ${value}\n`), `mellomrom ${value}`).toBe(true);
        expect(flagged("env-example", `${name}=${value}\r\n`), `CRLF ${value}`).toBe(true);
        expect(flagged("env-example", `${name}=${value}\r`), `CR ${value}`).toBe(true);
      }
    }
    expect(flagged("env-example", `${NAME}=on # slår på\n`)).toBe(true);
    expect(flagged("env-example", `${String.fromCodePoint(0xfeff)}${NAME}=true\n`)).toBe(true);
    expect(flagged("env-example", `FOO=1; ${NAME}=true\n`)).toBe(true);
    expect(flagged("env-example", `FOO=a \\\n${NAME}=true\n`)).toBe(true);
    expect(flagged("env-example", `${NAME}="${ref(NAME, ":-true")}"\n`)).toBe(true);
    expect(flagged("env-example", `${NAME}=$OTHER\n`)).toBe(true);
    expect(violationsOf("env-example", `FOO=1\r\n${NAME}=on\r\n`)[0]).toContain("env-example.x:2:");
  });

  it("kommenterte tilordninger (`# NAVN=verdi`) teller som tilordninger (fila kopieres til .env og noen fjerner #); prosa som bare nevner navnet teller ikke", () => {
    for (const value of ["true", "1", "on", "enforce", "yes"]) {
      expect(flagged("env-example", `# ${NAME}=${value}\n`), `# ${value}`).toBe(true);
      expect(flagged("env-example", `#${NAME}=${value}\n`), `#${value}`).toBe(true);
      expect(flagged("env-example", `## ${NAME}=${value}\r\n`), `## ${value}`).toBe(true);
    }
    expect(learningFlagAssignments({ label: "e", kind: "env-example", text: `# ${NAME}=on\n` })[0]?.form).toBe("kommentert eksempel");
    mustPass("env-example", {
      "prosa med navnet": `# Slå på med ${NAME}=on etter at eieren har navngitt en D\n`,
      "prosa uten likhetstegn": `# ${NAME} styrer læringslaget\n`,
      "kommentert AV": `# ${NAME}=off\n`,
      "kommentert tom": `# ${NAME}=\n`,
      "kommentert AV med kommentar": `# ${NAME}=false      # standard\n`
    });
  });

  it("AV-former og andre navn: tom, off, false, 0, no og disabled (alle skrivemåter) gir ingen funn; navn som bare ligner gir det heller ikke", () => {
    for (const off of ["", "false", "0", "off", "OFF", "no", "disabled", '""', "''", '"off"', "False"]) expect(violationsOf("env-example", `${NAME}=${off}\n`), JSON.stringify(off)).toEqual([]);
    for (const other of ["JARVIS_EV_X", "JARVIS_LEARNINGX_Y", "JARVIS_CITY", "KOMMENTAR_JARVIS_LEARNING_X"]) expect(violationsOf("env-example", `${other}=true\n`), other).toEqual([]);
    // Skanneren er ikke linjeforankret (fail closed): et flaggnavn som står etter et annet ord på linjen leses likevel som en tilordning.
    expect(flagged("env-example", `KOMMENTAR ${NAME}=true\n`)).toBe(true);
    expect(violationsOf("env-example", `# bare kommentar\n\nFOO=bar\n`)).toEqual([]);
  });

  it("dynamisk flaggnavn og små bokstaver: prefiks uten navn og små bokstaver feller", () => {
    expect(flagged("env-example", `JARVIS_LEARNING_$X=true\n`)).toBe(true);
    expect(flagged("env-example", `${NAME.toLowerCase()}=true\n`)).toBe(true);
    expect(flagged("env-example", `${NAME.toLowerCase()}=off\n`)).toBe(false);
  });
});

describe("service-env.mjs (tekstlaget): objekt-, tuple-, uttrykks-, tilordnings-, malstreng- og beregnede former feller; navnelister og AV gjør det ikke", () => {
  const wrap = (inner: string): string => `export const FIXED_ENV = { api: { ${inner} } };\n`;

  it("klasse 1: objektegenskaper (identifikator, sitert, beregnet streng) med PÅ-verdier (streng, bool, tall, backtick) feller; AV-verdier gjør det ikke", () => {
    mustFlag("service-env", {
      "streng": wrap(`${NAME}: "true"`),
      "enkeltsitert": wrap(`${NAME}: 'on'`),
      "bool": wrap(`${NAME}: true`),
      "tall": wrap(`JARVIS_CI_X: 1`),
      "sitert nøkkel": wrap(`"JARVIS_RELATIONAL_LEARNING_X": "on"`),
      "beregnet streng-nøkkel": wrap(`["${NAME}"]: "1"`),
      "backtick": wrap(`${NAME}: \`on\``),
      "enforce": wrap(`${NAME}: "enforce"`),
      "yes": wrap(`${NAME}: "yes"`),
      "stor ON": wrap(`${NAME}: "ON"`),
      "små bokstaver": wrap(`${NAME.toLowerCase()}: "true"`),
      "sammensatt streng": wrap(`${NAME}: "on" + suffix`)
    });
    mustPass("service-env", {
      "AV streng": wrap(`${NAME}: "false", JARVIS_CI_Y: "", JARVIS_LEARNING_Z: 0`),
      "AV off": wrap(`${NAME}: "off"`),
      "AV bool": wrap(`${NAME}: false`),
      "AV backtick": wrap(`${NAME}: \`off\``),
      "andre navn": wrap(`JARVIS_DB_HOST: "true", JARVIS_LEARNINGX: "true", JARVIS_CITY: 1`)
    });
  });

  it("klasse 2 (to-elements-liste og kall med standardverdi): [NAVN, verdi] og hent(NAVN, standard) feller når verdien er PÅ eller et uttrykk; en liste med flere elementer er en navneliste", () => {
    mustFlag("service-env", {
      "tuple streng": `export const D = [["${NAME}", "true"]];\n`,
      "tuple backtick": `export const D = [["${NAME}", \`on\`]];\n`,
      "tuple enforce": `export const D = [["${NAME}", "enforce"]];\n`,
      "tuple uttrykk": `export const D = [["${NAME}", process.env.X]];\n`,
      "tuple navn som verdi": `export const D = [["${NAME}", "JARVIS_BROWSER_GATEWAY_PORT"]];\n`,
      "tuple over flere linjer": `export const D = [\n  ["${NAME}",\n    "true"]\n];\n`,
      "kall med standard": `const v = env("${NAME}", "true");\n`,
      "kall med uttrykk": `const v = env("${NAME}", fallback);\n`,
      "kall med flere argumenter": `const v = env("${NAME}", "yes", extra);\n`
    });
    mustPass("service-env", {
      "tuple AV": `export const D = [["${NAME}", "off"]];\n`,
      "tuple tom": `export const D = [["${NAME}", ""]];\n`,
      "navneliste to (flagget som andre element)": `export const SERVICE_ENV = { api: ["JARVIS_BROWSER_GATEWAY_PORT", "${NAME}"] };\n`,
      "navneliste tre": `export const L = ["${NAME}", "JARVIS_X", "JARVIS_Y"];\n`,
      "navneliste lang": `export const L = ["A", "${NAME}", "B", "true"];\n`,
      "kall AV": `const v = env("${NAME}", "off");\n`
    });
  });

  it("klasse 3 (uttrykk): !== \"false\", ??, ||, ??=, ===, == og sammenligninger er PÅ som standard, et uttrykk eller tvetydige og feller; === med PÅ-verdi er et eksplisitt påslag og trygt", () => {
    mustFlag("service-env", {
      "!== false": wrap(`${NAME}: process.env.${NAME} !== "false" ? "true" : "false"`),
      "!== off": `const on = process.env.${NAME} !== "off";\n`,
      "!= null": `const on = env.${NAME} != null;\n`,
      "?? true": wrap(`${NAME}: process.env.${NAME} ?? "true"`),
      "?? on": `const x = process.env.${NAME} ?? "on";\n`,
      "|| yes": `const x = env["${NAME}"] || 'yes';\n`,
      "??= true": `env.${NAME} ??= "true";\n`,
      "||= 1": `env.${NAME} ||= "1";\n`,
      "?? uttrykk": `const x = process.env.${NAME} ?? defaultValue;\n`,
      "=== off tvetydig": `const on = process.env.${NAME} === "off";\n`,
      "== ": `const on = process.env.${NAME} == "";\n`
    });
    mustPass("service-env", {
      "|| off": `const x = env.${NAME} || "off";\n`,
      "|| tom": `const x = env["${NAME}"] || '';\n`,
      "=== on trygg": `const on = process.env.${NAME} === "on";\n`,
      "== true trygg": `const on = process.env.${NAME} == "true";\n`,
      "?? off": `const x = process.env.${NAME} ?? "off";\n`,
      "?? tom": `const x = process.env.${NAME} ?? "";\n`
    });
  });

  it("klasse 4 (tilordning): e.NAVN = \"true\", e[\"NAVN\"] = \"1\", e[`NAVN`] = on og NAVN = true feller (e[\"NAVN\"] = ... ble tidligere lest som tom verdi); tilordning av AV gjør det ikke", () => {
    mustFlag("service-env", {
      "punktum": `const e = {}; e.${NAME} = "true";\n`,
      "hakeparentes": `const e = {}; e["${NAME}"] = "1";\n`,
      "hakeparentes enkel": `e['${NAME}'] = 'on';\n`,
      "hakeparentes backtick": `e[\`${NAME}\`] = "enforce";\n`,
      "variabel": `const ${NAME} = "true";\n`,
      "Object.assign": `Object.assign(e, { ${NAME}: "true" });\n`,
      "tilordning uten mellomrom": `e.${NAME}="true";\n`
    });
    mustPass("service-env", {
      "punktum AV": `const e = {}; e.${NAME} = "false";\n`,
      "hakeparentes AV": `e["${NAME}"] = "";\n`,
      "variabel AV": `const ${NAME} = "off";\n`
    });
  });

  it("klasse 5 (beregnede og sammensatte navn): et prefiks uten navn (`JARVIS_LEARNING_` + x, malstreng med uttrykk) feller; kommentarer og strenger med URL er ikke kommentarer", () => {
    mustFlag("service-env", {
      "konkatenert nøkkel": wrap(`["JARVIS_LEARNING_" + "X"]: "true"`),
      "malstreng-nøkkel": wrap(`[\`JARVIS_CI_${ref("part")}\`]: "1"`),
      "prefiks i streng": `const p = "JARVIS_RELATIONAL_LEARNING_";\n`,
      "startsWith": `names.filter((n) => n.startsWith("JARVIS_LEARNING_"));\n`
    });
    mustPass("service-env", {
      "linjekommentar": `// ${NAME}: "true"\nexport const A = 1;\n`,
      "blokkommentar": `/* ${NAME}: "true" */ export const A = 1;\n`,
      "kommentar etter AV": wrap(`${NAME}: "off" /* ${NAME}: "true" */`),
      "URL i streng er ikke kommentar": `export const U = "http://x"; export const V = { ${NAME}: "off" };\n`
    });
    expect(blankJsComments('const a = "http://x"; // ' + NAME + "\n")).toBe('const a = "http://x"; ' + " ".repeat(NAME.length + 3) + "\n");
  });

  it("klasse 6 (andre uleselige verdier): objekt/liste som verdi, funksjonskall, variabel og spredning som verdi er ukjent form og feller", () => {
    mustFlag("service-env", {
      "kall": wrap(`${NAME}: String(true)`),
      "variabel": wrap(`${NAME}: enabled`),
      "objekt": wrap(`${NAME}: { on: true }`),
      "liste": wrap(`${NAME}: ["on"]`),
      "mal med innsetting": wrap(`${NAME}: \`${ref('"true"')}\``),
      "tom verdi": `export const A = { ${NAME}: };\n`
    });
  });
});

describe("evaluert lag: service-env.mjs som DATA (beregnede nøkler, sammensatte navn og mal-strenger ser tekstskanneren ikke)", () => {
  const compute = (...parts: string[]): string => parts.join("");

  it("selvtest: nøkler, NAVN=verdi-strenger og to-elements-lister med PÅ-verdi feller, uansett hvordan navnet er bygget; AV, navnelister og andre navn gjør det ikke", () => {
    const bad = (value: unknown): string[] => evaluatedServiceEnvViolations({ FIXED_ENV: value as never });
    expect(bad({ api: { [compute("JARVIS_", "LEARNING_X")]: "true" } })).toEqual([expect.stringContaining("FIXED_ENV.api.JARVIS_LEARNING_X")]);
    expect(bad({ api: { [compute("jarvis_", "ci_x")]: 1 } })).toHaveLength(1);
    expect(bad({ api: { JARVIS_CI_X: true } })).toHaveLength(1);
    expect(bad({ api: { JARVIS_CI_X: "enforce" } })).toHaveLength(1);
    expect(bad({ api: [`JARVIS_RELATIONAL_LEARNING_X=${compute("tr", "ue")}`] })).toEqual([expect.stringContaining("(NAVN=verdi)")]);
    expect(bad({ api: [[compute("JARVIS_", "LEARNING_X"), "true"]] })).toEqual([expect.stringContaining("(to-elements-liste)")]);
    expect(bad({ api: [["JARVIS_LEARNING_X", "JARVIS_BROWSER_GATEWAY_PORT"]] })).toHaveLength(1);
    expect(bad({ api: [["JARVIS_LEARNING_X", { on: true }]] })).toHaveLength(1);
    expect(bad({ api: { JARVIS_CI_X: { on: true } } })).toEqual([expect.stringContaining("en samling som verdi")]);
    expect(bad({ api: { JARVIS_CI_X: () => "on" } })).toEqual([expect.stringContaining("en funksjon som verdi")]);
    expect(evaluatedServiceEnvViolations({ helper: () => 1 })).toEqual([expect.stringContaining("service_env_function")]);
    // dypt nøstet blir lest, men for dypt feller
    expect(bad({ a: { b: { c: { JARVIS_CI_X: "on" } } } })).toHaveLength(1);
    let deep: unknown = { JARVIS_CI_X: "off" };
    for (let i = 0; i < 12; i += 1) deep = { n: deep };
    expect(bad(deep)).toEqual([expect.stringContaining("nesting dypere enn 8")]);
    // positiv kontroll
    expect(bad({ api: { JARVIS_CI_X: "off", JARVIS_LEARNING_Y: "", JARVIS_LEARNING_Z: 0, JARVIS_CI_W: false, JARVIS_CI_V: null, JARVIS_CI_U: undefined } })).toEqual([]);
    expect(bad({ api: ["JARVIS_LEARNING_X", "JARVIS_CI_Y", "JARVIS_DB_HOST"], worker: [["JARVIS_DB_HOST", "postgres"], "JARVIS_DB_PORT=5432"] })).toEqual([]);
    expect(bad({ api: [`JARVIS_CI_X=${"off"}`, "JARVIS_CI_Y=", "JARVIS_CI_Z=0"] })).toEqual([]);
    expect(bad({ api: { JARVIS_DB_HOST: "true", OTHER: 1 } })).toEqual([]);
  });

  it("det virkelige service-env.mjs er data uten læringsflagg i evaluert form, og laget leser faktisk dataene (gulv)", () => {
    const exports = serviceEnvModule as unknown as Record<string, unknown>;
    expect(evaluatedServiceEnvViolations(exports)).toEqual([]);
    expect(Object.keys(exports)).toEqual(expect.arrayContaining(["CORE_ENV", "FIXED_ENV", "SERVICE_ENV", "NEVER_IN_RUNTIME", "PLATFORM_ENV"]));
    const service = exports["SERVICE_ENV"] as Record<string, string[]>;
    expect(service["api"]?.length).toBeGreaterThan(200);
    expect(Object.keys(exports["FIXED_ENV"] as object).sort()).toEqual(expect.arrayContaining(["api", "worker"]));
    // Et påslått læringsflagg SATT INN i de virkelige dataene feller laget (kopi: modulen røres ikke).
    const mutated = { ...exports, FIXED_ENV: { ...(exports["FIXED_ENV"] as object), api: { ...((exports["FIXED_ENV"] as Record<string, object>)["api"] as object), [compute("JARVIS_", "LEARNING_", "TEST")]: "enforce" } } };
    expect(evaluatedServiceEnvViolations(mutated)).toHaveLength(1);
  });
});

describe("de virkelige filene: ingen læringsflagg, ikke-tomme gulv, og den FINE skanneren feller injiserte brudd ALENE (uten den grove navnetesten)", () => {
  const sources = loadFlagSources(ROOT);
  const bySource = (label: string): SourceFile => sources.find((s) => s.label === label) as SourceFile;
  const composeMain = bySource("infra/local/docker-compose.yml");
  const env = bySource(".env.example");
  const svc = bySource("infra/local/service-env.mjs");
  const toCrlf = (s: SourceFile): SourceFile => ({ ...s, text: s.text.replace(/\r?\n/g, "\r\n") });
  const withText = (s: SourceFile, text: string): SourceFile => ({ ...s, text });
  const eolOf = (s: SourceFile): string => (s.text.includes("\r\n") ? "\r\n" : "\n");
  /** Setter linjene inn rett etter første `environment:`-linje med innrykket til neste linje (så vi ikke avhenger av et bestemt tjenestenavn eller en bestemt miljøvariabel). Linjeskiftene i filen bevares (CRLF forblir CRLF). */
  const inject = (s: SourceFile, lines: string[]): SourceFile => {
    const eol = eolOf(s);
    const all = s.text.split(eol);
    const at = all.findIndex((l) => /^\s+environment:\s*$/.test(l));
    expect(at, "fant en environment:-blokk").toBeGreaterThanOrEqual(0);
    const indent = /^(\s*)/.exec(all[at + 1] ?? "")?.[1] ?? "      ";
    all.splice(at + 1, 0, ...lines.map((l) => `${indent}${l}`));
    return withText(s, all.join(eol));
  };
  const appendEnv = (s: SourceFile, line: string): SourceFile => withText(s, `${s.text.replace(/\s*$/, "")}${eolOf(s)}${line}${eolOf(s)}`);
  const svcInject = (s: SourceFile, entry: string): SourceFile => {
    const anchor = 'JARVIS_DB_HOST: "postgres"';
    expect(s.text.split(anchor).length, "ankeret står nøyaktig to ganger (api og worker)").toBe(3);
    return withText(s, s.text.replace(anchor, `${anchor}, ${entry}`));
  };

  it("kildene som leses er compose-filene under infra/, service-env.mjs og .env.example, og hver yml/yaml under infra/ er med (en compose-fil med et annet navn slipper ikke unna)", () => {
    expect(sources.map((s) => s.kind).sort()).toEqual(expect.arrayContaining(["compose", "env-example", "service-env"]));
    const compose = sources.filter((s) => s.kind === "compose").map((s) => s.label).sort();
    expect(compose).toEqual(["infra/backup/docker-compose.backup-status.yml", "infra/job-runner/docker-compose.job-runner.yml", "infra/job-runner/docker-compose.model-relay.yml", "infra/local/docker-compose.yml"]);
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.ya?ml$/.test(name)) found.push(relative(ROOT, full).split("\\").join("/"));
      }
    };
    walk(join(ROOT, "infra"));
    expect(found.sort()).toEqual(compose);
    for (const name of ["docker-compose.yml", "docker-compose.override.yaml", "compose.yml", "compose.prod.yaml", "docker-compose.job-runner.yml"]) expect(COMPOSE_FILE_RE.test(name), name).toBe(true);
    for (const name of ["config.yml", "docker-compose.json", "mycompose.yml", "docker-composer.yml.txt"]) expect(COMPOSE_FILE_RE.test(name), name).toBe(false);
  });

  it("ingen læringsflagg står PÅ, står i en ulesbar form eller bygges dynamisk i noen av kildene, også når filene har Windows-linjeskift", () => {
    expect(learningFlagViolations(sources)).toEqual([]);
    expect(learningFlagViolations(sources.map(toCrlf))).toEqual([]);
    // Kun de ERKLÆRTE flaggene (WP-CI1a) står i kildene, hver nøyaktig på sin kanoniske linje; ingen andre læringsnavn.
    for (const s of sources) expect(discoverLearningFlags(s), s.label).toEqual(declaredFlagsIn(s.label));
    expect(declaredFlagLineViolations(sources)).toEqual([]);
    expect(declaredFlagLineViolations(sources.map(toCrlf))).toEqual([]);
  });

  it("et erklært flagg kan ikke få en annen form: annen standardverdi, ekstra linje, eksplisitt nøkkel, escape-sekvens eller tilordning i .env.example felles", () => {
    const flag = "JARVIS_CI_EXPERIENCE";
    const canonical = DECLARED_LEARNING_FLAGS.find((d) => d.flag === flag)!.lines;
    expect(sources.filter((s) => declaredFlagsIn(s.label).includes(flag)).map((s) => s.label).sort()).toEqual([".env.example", "infra/local/docker-compose.yml", "infra/local/service-env.mjs"]);
    /** Bytter forekomst nummer `nth` (0 = første) av den kanoniske linjen. */
    const swap = (s: SourceFile, from: string, to: string, nth = 0): SourceFile => {
      const parts = s.text.split(from);
      expect(parts.length, "den kanoniske linjen finnes så mange ganger").toBeGreaterThan(nth + 1);
      return withText(s, parts.slice(0, nth + 1).join(from) + to + parts.slice(nth + 1).join(from));
    };
    const composeLine = canonical["infra/local/docker-compose.yml"]![0]!;
    expect(canonical["infra/local/docker-compose.yml"]).toHaveLength(2);
    const cases: Array<[string, SourceFile]> = [
      ["compose: migrate-linjen standard true", swap(composeMain, composeLine, `      ${flag}: "${ref(flag, ":-true")}"`)],
      ["compose: api-linjen standard true", swap(composeMain, composeLine, `      ${flag}: "${ref(flag, ":-true")}"`, 1)],
      ["compose: standard off (ikke den kanoniske linjen)", swap(composeMain, composeLine, `      ${flag}: "${ref(flag, ":-off")}"`, 1)],
      ["compose: en linje fjernet", swap(composeMain, `${composeLine}\n`, "")],
      ["compose: eksplisitt nøkkel", inject(composeMain, [`? ${flag}`, ': "true"'])],
      ["compose: ekstra linje i en annen tjeneste", inject(composeMain, [`${flag}: "off"`])],
      ["compose: escape skjuler navnet", inject(composeMain, ['"JARVIS_CI_EXP\\x45RIENCE": "true"'])],
      ["service-env: ekstra oppføring", svcInject(svc, `${flag}: "off"`)],
      [".env.example: tilordnet true", swap(env, canonical[".env.example"]![0]!, `${flag}=true`)],
      [".env.example: ny utkommentert linje", appendEnv(env, `# ${flag}=true`)]
    ];
    for (const [label, mutated] of cases) expect(declaredFlagLineViolations([mutated]).length, label).toBeGreaterThan(0);
  });

  it("ikke-tomme gulv: parserne leser de virkelige filene (hundrevis av JARVIS_-oppgaver i compose og .env.example, de faste tjenestekoblingene i service-env), og kjente verdier leses riktig", () => {
    const generic = (s: SourceFile): string[] => [...new Set([...normalizeNewlines(s.text).matchAll(/(?<![A-Za-z0-9_])JARVIS_[A-Z0-9_]+/g)].map((m) => m[0]))];
    expect(flagAssignments(composeMain, generic(composeMain)).length).toBeGreaterThan(300);
    expect(flagAssignments(env, generic(env)).length).toBeGreaterThan(80);
    // I service-env er nesten alle navn rene navnelister (pass-through uten verdi, derfor ingen tilordning); verdiene står i de faste tjenestekoblingene.
    expect(flagAssignments(svc, generic(svc)).length).toBeGreaterThanOrEqual(8);
    expect(flagAssignments(composeMain, ["JARVIS_DB_HOST"]).find((a) => a.line > 0)?.value).toBe("postgres");
    expect(flagAssignments(svc, ["JARVIS_DB_HOST", "JARVIS_DB_PORT", "JARVIS_TRACE_FILE", "JARVIS_VOICE_URL"]).map((a) => [a.flag, a.value])).toEqual(
      expect.arrayContaining([["JARVIS_DB_HOST", "postgres"], ["JARVIS_DB_PORT", "5432"], ["JARVIS_TRACE_FILE", "/tmp/traces.jsonl"], ["JARVIS_VOICE_URL", "http://voice-gateway:3020"]])
    );
    expect(flagAssignments(env, ["JARVIS_API_PORT"]).find((a) => a.line > 0)?.value).toBe("3010");
    expect(flagAssignments(toCrlf(env), ["JARVIS_API_PORT"]).find((a) => a.line > 0)?.value).toBe("3010");
    expect(flagAssignments(toCrlf(composeMain), ["JARVIS_DB_HOST"]).find((a) => a.line > 0)?.value).toBe("postgres");
  });

  it("reviewerens ti ekte-fil-mutanter (p12) og flere til: den FINE skanneren feller hver for seg, i LF og i CRLF, og de urørte filene er rene (RF02/03/05-08/10 døde tidligere KUN av den grove navnetesten)", () => {
    const cases: Array<[string, () => SourceFile]> = [
      [".env.example NAME=true", () => appendEnv(env, `${NAME}=true`)],
      [".env.example NAME=true (hele filen CRLF)", () => appendEnv(toCrlf(env), `${NAME}=true`)],
      [".env.example NAME=enforce", () => appendEnv(env, `${NAME}=enforce`)],
      [".env.example export med mellomrom", () => appendEnv(env, `export ${NAME} = "on"`)],
      [".env.example kommentert eksempel", () => appendEnv(env, `# ${NAME}=true`)],
      ["compose :-true", () => inject(composeMain, [`${NAME}: "${ref(NAME, ":-true")}"`])],
      ["compose :-true (hele filen CRLF)", () => inject(toCrlf(composeMain), [`${NAME}: "${ref(NAME, ":-true")}"`])],
      ["compose literal true", () => inject(composeMain, [`${NAME}: true`])],
      ["compose enforce", () => inject(composeMain, [`${NAME}: enforce`])],
      ["compose flow mapping", () => inject(composeMain, [`X_LEARN: { ${NAME}: "true" }`])],
      ["compose flerlinjeverdi", () => inject(composeMain, [`${NAME}:`, "  true"])],
      ["compose nøstet standard", () => inject(composeMain, [`${NAME}: "${ref(NAME, `:-${ref("ON", ":-true")}`)}"`])],
      ["compose listeform sitert", () => inject(composeMain, [`- "${NAME}=true"`])],
      ["compose listeform med standard", () => inject(composeMain, [`- ${NAME}=${ref(NAME, ":-on")}`])],
      ["compose dynamisk navn", () => inject(composeMain, [`JARVIS_LEARNING_${ref("X")}: "true"`])],
      ["service-env literal true", () => svcInject(svc, `${NAME}: "true"`)],
      ["service-env !== \"false\"", () => svcInject(svc, `${NAME}: process.env.${NAME} !== "false" ? "true" : "false"`)],
      ["service-env ??", () => svcInject(svc, `${NAME}: process.env.${NAME} ?? "true"`)],
      ["service-env backtick", () => svcInject(svc, `${NAME}: \`on\``)],
      ["service-env sitert beregnet nøkkel", () => svcInject(svc, `["${NAME}"]: 1`)],
      ["service-env konkatenert nøkkel", () => svcInject(svc, `["JARVIS_LEARNING_" + "X"]: "true"`)],
      ["service-env tilordning", () => withText(svc, `${svc.text}\nconst e = {}; e.${NAME} = "true";\n`)],
      ["service-env tuple", () => withText(svc, `${svc.text}\nexport const D = [["${NAME}", "true"]];\n`)]
    ];
    expect(cases.length).toBeGreaterThanOrEqual(23);
    for (const [label, build] of cases) {
      const mutated = build();
      expect(learningFlagViolations([mutated]).length, `${label}: den fine skanneren alene`).toBeGreaterThan(0);
      const original = sources.find((s) => s.label === mutated.label) as SourceFile;
      expect(learningFlagViolations([original]), `${label}: den urørte filen`).toEqual([]);
    }
    // Kontroll: AV-varianter av de samme injeksjonene er rene (skanneren feller ikke bare alt som ligner).
    for (const clean of [appendEnv(env, `${NAME}=off`), inject(composeMain, [`${NAME}: "${ref(NAME, ":-off")}"`]), inject(composeMain, [`- "${NAME}=false"`]), inject(composeMain, [`X_LEARN: { ${NAME}: "off" }`]), svcInject(svc, `${NAME}: "off"`), appendEnv(toCrlf(env), `${NAME}=`)]) {
      expect(learningFlagViolations([clean]), clean.label).toEqual([]);
    }
  });
});
