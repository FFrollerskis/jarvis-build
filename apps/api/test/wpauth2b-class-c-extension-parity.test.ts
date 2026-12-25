import { describe, expect, it } from "vitest";
import {
  CLASS_C_EXTENSION_TOOL_KEYS,
  CLASS_C_PIPELINE_FLAG,
  assessClassCAdapterReads,
  classCExtensionsEnabled,
  defaultClassCAdapters,
  type ClassCAdapterReadSample
} from "@jarvis/tool-gateway";
import { createClassCWiring } from "../src/class-c-wiring.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";

/**
 * WP-AUTH2b: adapterne og utvidelsesverktøyene (`github.get_issue_comment`, `drive.untrash`) styres av SAMME miljøvariabel (`JARVIS_CLASS_C_PIPELINE`) og må alltid være av eller på sammen: api og worker kaller begge
 * `createClassCWiring` (adaptere) og `firstWaveTools` (verktøy) med samme miljø. Hvis de kunne skilles, ville en adapter lese med en handling som ikke finnes (fail-lukket nå, men aldri ønsket). Ren test (ingen database).
 */
const ADAPTER_KEYS_NEEDING_EXTENSIONS = ["github.comment_on_issue", "drive.untrash"];

describe("API/worker-parity: adapterne og utvidelsesverktøyene følger samme flagg", () => {
  it("for hver gyldig verdi (inkl. store/små bokstaver og blanke) er adapterne på hvis og bare hvis utvidelsesverktøyene er det", () => {
    for (const value of [undefined, "", " ", "off", " OFF ", "observe", " Observe", "enforce", " ENFORCE "]) {
      const env = value === undefined ? {} : { [CLASS_C_PIPELINE_FLAG]: value };
      const adaptersOn = createClassCWiring(env).options.classCPipeline !== undefined;
      expect(classCExtensionsEnabled(env), JSON.stringify(value)).toBe(adaptersOn);
    }
  });

  it("en ukjent verdi gir aldri en halv tilstand: koblingen kaster (oppstarten stopper, WP-SECFIX8 H1) og verktøyene registreres ikke", () => {
    for (const value of ["bogus", "1", "true", "enforced"]) {
      const env = { [CLASS_C_PIPELINE_FLAG]: value };
      expect(() => createClassCWiring(env), value).toThrow(/^jarvis_class_c_pipeline_invalid:/);
      expect(classCExtensionsEnabled(env), value).toBe(false);
    }
  });

  it("med flagget PÅ registrerer oppstartsloggen de tre nye adapternøklene (28 til sammen), og med flagget AV finnes ingen logg og ingen pipeline", () => {
    const on = createClassCWiring({ [CLASS_C_PIPELINE_FLAG]: "enforce" });
    const text = JSON.stringify(on.log);
    for (const key of ["github.comment_on_issue", "vercel.upsert_env", "drive.untrash"]) expect(text, key).toContain(`"${key}"`);
    expect(on.options.classCPipeline?.adapterKeys()).toHaveLength(28);
    const off = createClassCWiring({});
    expect(off).toEqual({ options: {}, log: null });
  });
});

describe("kobling: to av adapterne kan KUN lese og rulle tilbake når utvidelsesverktøyene er registrert", () => {
  const samples: Record<string, ClassCAdapterReadSample[]> = {
    "github.comment_on_issue": [{ parameters: { repo: "owner/repo", issue_number: "7", body: "x" }, mutation: { external_id: "9001", data: null } }],
    "drive.untrash": [{ parameters: { file_id: "file-1" } }]
  };
  const adapters = defaultClassCAdapters().filter((a) => ADAPTER_KEYS_NEEDING_EXTENSIONS.includes(a.key));

  it("med utvidelsene i registeret er lesingene gyldige (klasse A i samme verktøy eller preflight_action)", () => {
    expect(adapters.map((a) => a.key).sort()).toEqual([...ADAPTER_KEYS_NEEDING_EXTENSIONS].sort());
    expect(assessClassCAdapterReads(productionClassCUniverse(), adapters, samples)).toEqual([]);
  });

  it("uten utvidelsene (flagg-AV-formen) feller den statiske vakten begge: lesingen finnes ikke / handlingen finnes ikke", () => {
    const withoutExtensions = productionClassCUniverse().filter((d) => !CLASS_C_EXTENSION_TOOL_KEYS.includes(`${d.tool_id}.${d.action}`));
    const violations = assessClassCAdapterReads(withoutExtensions, adapters, samples);
    expect(violations).toHaveLength(2);
    expect(violations.some((v) => v.startsWith("github.comment_on_issue:") && v.includes("leser «get_issue_comment» (ikke registrert i verktøyet)"))).toBe(true);
    expect(violations.some((v) => v.startsWith("drive.untrash:") && v.includes("adapter uten definisjon i produksjonsregisteret"))).toBe(true);
  });
});
