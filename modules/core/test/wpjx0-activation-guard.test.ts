import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jxActivationVerdict, type JxActivationFile, type JxPortStatusEntry } from "../../../ops/acceptance/jx-activation.mjs";
import { evaluateGate, evaluateOrl, gateWeaknesses, makeGateContext } from "../../../packages/contracts/src/program/gates.ts";
import { loadProgramData, makeFileReader } from "../../../packages/contracts/src/program/fs-loader.ts";
import {
  activationGuard, composeAssignments, envExampleAssignments, isOffValue, loadActivationSources, onViolations, serviceEnvAssignments, type SourceFile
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
    expect(guard("service-env", `  api: { ${FLAG}: "off" }, // ${FLAG}: "true" i kommentar`)).toHaveLength(1);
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
