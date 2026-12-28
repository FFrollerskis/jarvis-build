import type { RadarAdapterEntry, RadarAdapterInput, RadarAdapterResult, RadarSourceAdapter } from "@jarvis/contracts";
import { RADAR_MAX_ENTRIES, RADAR_MAX_RAW_SUMMARY_CHARS, RADAR_MAX_RAW_TITLE_CHARS, buildFacts, cut, failed, isRecord, parseBoundedJson, severityOf } from "./bounded.ts";

/**
 * OSV-skjemaet (formatet, ikke en leverandør). NOT VERIFIED mot skjemateksten i dette bygget (verten er ikke nåbar herfra). Feltene som leses og MÅ sjekkes: `id`, `summary`, `details`, `published`, `modified`, `withdrawn`,
 * `affected[].package.{ecosystem,name}`, `affected[].ranges[].type` (`SEMVER`/`ECOSYSTEM`), `.events[].fixed`, `database_specific.severity` (fritt felt i skjemaet) og listeformen `{ "vulns": [...] }`.
 * Ett element per (varsel, pakke, fikset versjon). Ukjente felt ignoreres; feil TYPE i et lest felt avviser hele dokumentet. Et tilbaketrukket varsel (`withdrawn`) hoppes over.
 */
const MAX_AFFECTED_PER_RECORD = 20;
const MAX_RANGES = 10;
const MAX_EVENTS = 50;
const MAX_FIXED_PER_PACKAGE = 10;

interface Pair {
  readonly ecosystem: string;
  readonly name: string;
  readonly fixed: string | undefined;
}

function records(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return null;
  if (Array.isArray(value["vulns"])) return value["vulns"];
  return typeof value["id"] === "string" ? [value] : null;
}

/** Fiksede versjoner fra SEMVER-/ECOSYSTEM-områder (GIT-områder er commit-hasher og brukes ikke). */
function fixedVersions(affected: Record<string, unknown>, cap: { truncated: boolean }): string[] {
  const out: string[] = [];
  const ranges = Array.isArray(affected["ranges"]) ? affected["ranges"] : [];
  if (ranges.length > MAX_RANGES) cap.truncated = true;
  for (const range of ranges.slice(0, MAX_RANGES)) {
    if (!isRecord(range) || (range["type"] !== "SEMVER" && range["type"] !== "ECOSYSTEM")) continue;
    const events = Array.isArray(range["events"]) ? range["events"] : [];
    if (events.length > MAX_EVENTS) cap.truncated = true;
    for (const event of events.slice(0, MAX_EVENTS)) {
      const fixed = isRecord(event) ? event["fixed"] : undefined;
      if (typeof fixed !== "string" || out.includes(fixed)) continue;
      if (out.length >= MAX_FIXED_PER_PACKAGE) cap.truncated = true;
      else out.push(fixed);
    }
  }
  return out;
}

/** Pakkene et varsel berører (én per fikset versjon); `null` = feil type i et lest felt. */
function affectedPairs(record: Record<string, unknown>, cap: { truncated: boolean }): Pair[] | null {
  const affected = record["affected"] === undefined ? [] : record["affected"];
  if (!Array.isArray(affected)) return null;
  if (affected.length > MAX_AFFECTED_PER_RECORD) cap.truncated = true;
  const pairs: Pair[] = [];
  for (const item of affected.slice(0, MAX_AFFECTED_PER_RECORD)) {
    if (!isRecord(item)) return null;
    const pkg = item["package"];
    if (pkg === undefined) continue;
    if (!isRecord(pkg) || typeof pkg["ecosystem"] !== "string" || typeof pkg["name"] !== "string") return null;
    const fixed = fixedVersions(item, cap);
    for (const version of fixed.length === 0 ? [undefined] : fixed) pairs.push({ ecosystem: cut(pkg["ecosystem"], 80), name: cut(pkg["name"], 300), fixed: version });
  }
  return pairs;
}

export const osvJsonAdapter: RadarSourceAdapter = Object.freeze({
  id: "radar-adapter-osv-json",
  version: "1",
  format: "osv_json",
  parse({ body }: RadarAdapterInput): RadarAdapterResult {
    const json = parseBoundedJson(body);
    if (!json.ok) return json.result;
    const list = records(json.value);
    if (list === null) return failed("wrong_shape");
    const cap = { truncated: list.length > RADAR_MAX_ENTRIES };
    const entries: RadarAdapterEntry[] = [];
    for (const record of list.slice(0, RADAR_MAX_ENTRIES)) {
      if (!isRecord(record) || typeof record["id"] !== "string") return failed("wrong_shape");
      if (typeof record["withdrawn"] === "string") continue;
      const pairs = affectedPairs(record, cap);
      if (pairs === null) return failed("wrong_shape");
      const id = cut(record["id"], 200);
      const summary = cut(record["summary"], RADAR_MAX_RAW_TITLE_CHARS);
      const severity = severityOf(isRecord(record["database_specific"]) ? record["database_specific"]["severity"] : undefined);
      const published = record["published"] ?? record["modified"];
      // Nøkkelen er (varsel, pakke); fikset versjon tas med KUN når varselet har flere for samme pakke (ellers ville en rettet versjon gi et nytt emne og la den gamle muligheten stå åpen).
      const perPackage: Record<string, number> = Object.create(null) as Record<string, number>;
      for (const pair of pairs) {
        const pkg = `${pair.ecosystem}|${pair.name}`;
        perPackage[pkg] = (perPackage[pkg] ?? 0) + 1;
      }
      for (const pair of pairs.length === 0 ? [null] : pairs) {
        if (entries.length >= RADAR_MAX_ENTRIES) {
          cap.truncated = true;
          break;
        }
        const pkg = pair === null ? "" : `${pair.ecosystem}|${pair.name}`;
        entries.push({
          key: pair === null ? id : (perPackage[pkg] ?? 0) > 1 ? `${id}|${pkg}|${pair.fixed ?? ""}` : `${id}|${pkg}`,
          title: summary !== "" ? summary : id,
          summary: cut(record["details"], RADAR_MAX_RAW_SUMMARY_CHARS),
          facts: buildFacts({
            advisory_id: record["id"],
            severity,
            published,
            ...(pair === null ? {} : { ecosystem: pair.ecosystem, package: pair.name, version: pair.fixed })
          }),
          scan: pair === null ? [id] : [id, pair.ecosystem, pair.name]
        });
      }
    }
    return { error: null, entries, claims: [], truncated: cap.truncated };
  }
});
