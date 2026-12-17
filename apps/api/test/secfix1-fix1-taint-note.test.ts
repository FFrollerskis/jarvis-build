import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { describeTaintNote } from "@jarvis/tool-gateway";
import { secfix1ProductionDefinitions } from "./support/secfix1-definitions.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F7): taint-merknaden på kortet skal finnes for HVERT verktøy som kan merke en tur som ubetrodd, også id-er med bindestrek (`home-assistant`). Dashbordet har en egen kopi av id-formen;
 * en kildepinne holder den lik serverens.
 */
const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(join(here, rel), "utf8");

describe("F7: taint-merknaden dekker alle ubetrodde verktøy", () => {
  const untrusted = secfix1ProductionDefinitions().filter((d) => d.output_trust === "untrusted");

  it("det finnes ubetrodde definisjoner å sjekke (vakt mot en tom løkke)", () => {
    expect(untrusted.length).toBeGreaterThan(20);
  });

  it("describeTaintNote gir en merknad med verktøyet som kilde for HVER ubetrodde definisjon (røde for id-er med bindestrek før F7)", () => {
    const missing: string[] = [];
    for (const d of untrusted) {
      const id = `${d.tool_id}.${d.action}`;
      const note = describeTaintNote([`untrusted_output:${id}`]);
      if (note === null || !note.untrusted_sources.includes(id)) missing.push(id);
    }
    expect(missing).toEqual([]);
  });

  it("en id med bindestrek (home-assistant) gir merknad, og en uventet form utelates fortsatt", () => {
    expect(describeTaintNote(["untrusted_output:home-assistant.list_states"])?.untrusted_sources).toEqual(["home-assistant.list_states"]);
    expect(describeTaintNote(["untrusted_output:Ugyldig Id.x"])).toBeNull();
    expect(describeTaintNote(["untrusted_output:a.b c"])).toBeNull();
  });

  it("kildepinne: dashbordets id-mønster er identisk med serverens", () => {
    const server = /const TOOL_ID_SHAPE = (\/\^[^\n]*\$\/);/.exec(read("../../../modules/tool-gateway/src/mesh-bridge.ts"));
    expect(server).not.toBeNull();
    const dashboard = /s\.startsWith\("untrusted_output:"\) && (\/\^[^\n]*?\$\/)\.test\(/.exec(read("../../web/dashboard.html"));
    expect(dashboard).not.toBeNull();
    expect(dashboard![1]).toBe(server![1]);
  });
});
