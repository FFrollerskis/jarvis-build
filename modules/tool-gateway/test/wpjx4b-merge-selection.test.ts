import { describe, expect, it } from "vitest";
import { allMeshTools, crmMergeToolDefinitions, firstWaveTools, selectSurfaceTools, type ToolGateway } from "../src/index.ts";

/**
 * WP-JX4b del a: hvilke meldinger tilbyr eieren sammenslåingsverktøyene. Utvalg er ikke autorisasjon, men uten utvalg kan modellen aldri be om handlingen - så eierens vanligste formuleringer må treffe.
 * «slå» ender på en ikke-ASCII bokstav, så en ordgrense (`\b`) etter det treffer aldri: imperativen «slå sammen» ble først ikke gjenkjent.
 */
const definitions = firstWaveTools({}, { additionalTools: crmMergeToolDefinitions({ invoke: async () => ({ data: null }) }) });
const mappings = allMeshTools({ list: () => definitions } as unknown as ToolGateway);
const selected = (text: string, surface: "web_chat" | "telegram" | "voice" = "web_chat"): string[] =>
  selectSurfaceTools(surface, text, mappings).selected.map((m) => `${m.tool_id}.${m.action}`).filter((key) => /duplicate|merge/.test(key)).sort();

const ALL = ["business.list_duplicate_candidates", "business.merge_records", "business.split_merge"];

describe("WP-JX4b: utvalg av sammenslåingsverktøyene", () => {
  it.each([
    "Slå sammen Alfa og Beta",
    "slå sammen de to kontaktene",
    "Kan du slå disse to selskapene sammen?",
    "Vi slår dem sammen",
    "Har du slått dem sammen?",
    "Del opp sammenslåingen",
    "Del opp igjen de to",
    "Finnes det duplikater blant selskapene?"
  ])("«%s» tilbyr verktøyene", (text) => {
    expect(selected(text)).toEqual(ALL);
  });

  it.each(["slå på lyset i stua", "slå opp Alfa i kontaktene", "kan du telle sammen tallene?", "hva står i kalenderen i dag?", "del opp pizzaen"])("«%s» tilbyr ingen av dem", (text) => {
    expect(selected(text)).toEqual([]);
  });

  it("tale får dem aldri, uansett formulering", () => {
    expect(selected("Slå sammen Alfa og Beta", "voice")).toEqual([]);
  });
});
