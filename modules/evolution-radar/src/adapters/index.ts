import type { RadarFormat, RadarSourceAdapter } from "@jarvis/contracts";
import { atomAdapter } from "./atom.ts";
import { osvJsonAdapter } from "./osv-json.ts";
import { registryJsonAdapter } from "./registry-json.ts";
import { textAdapter } from "./text.ts";

/** Én adapter per FORMAT (lukket kart; ingen leverandør, ingen credentials, ingen nettverk). */
export const RADAR_ADAPTERS: Readonly<Record<RadarFormat, RadarSourceAdapter>> = Object.freeze({
  text: textAdapter,
  atom: atomAdapter,
  osv_json: osvJsonAdapter,
  registry_json: registryJsonAdapter
});

export { atomAdapter, decodeXmlText } from "./atom.ts";
export { RADAR_MAX_CLAIMS, RADAR_MAX_DEPTH, RADAR_MAX_ENTRIES, RADAR_MAX_INPUT_CHARS, RADAR_MAX_RAW_SUMMARY_CHARS, buildFacts, cutAtWord, jsonDepthExceeds, severityOf } from "./bounded.ts";
export { RADAR_TEXT_MAX_CHARS, htmlToText } from "./markup.ts";
export { osvJsonAdapter } from "./osv-json.ts";
export { registryJsonAdapter } from "./registry-json.ts";
export { textAdapter } from "./text.ts";
