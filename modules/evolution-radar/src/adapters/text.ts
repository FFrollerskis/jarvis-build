import type { RadarAdapterInput, RadarAdapterResult, RadarSourceAdapter } from "@jarvis/contracts";
import { RADAR_MAX_INPUT_CHARS, RADAR_MAX_RAW_SUMMARY_CHARS, failed } from "./bounded.ts";

/** Dagens oppførsel: hele dokumentet (HTML er allerede gjort om til tekst av hentingen) er ETT element med kildens navn som tittel. Ingen strukturerte fakta. */
export const textAdapter: RadarSourceAdapter = Object.freeze({
  id: "radar-adapter-text",
  version: "1",
  format: "text",
  parse({ body, sourceName }: RadarAdapterInput): RadarAdapterResult {
    if (body.length > RADAR_MAX_INPUT_CHARS) return failed("too_large");
    return {
      error: null,
      entries: [{ key: "page", title: sourceName, summary: body.slice(0, RADAR_MAX_RAW_SUMMARY_CHARS), facts: {}, scan: [] }],
      claims: [],
      truncated: body.length > RADAR_MAX_RAW_SUMMARY_CHARS
    };
  }
});
