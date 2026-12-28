import type { RadarAdapterInput, RadarAdapterResult, RadarFacts, RadarSourceAdapter } from "@jarvis/contracts";
import { RADAR_MAX_CLAIMS, RADAR_MAX_RAW_SUMMARY_CHARS, buildFacts, cut, failed, isRecord, parseBoundedJson } from "./bounded.ts";

/**
 * Pakkeregister-metadata (to dokumenterte formater, gjenkjent på FORMEN, aldri på leverandør). NOT VERIFIED mot registrenes dokumentasjon i dette bygget (vertene er ikke nåbare herfra). Feltene som leses og MÅ sjekkes:
 *  - `npm`-formen: `name`, `dist-tags.latest`, `versions` (nøklene) eller `time` (nøklene utenom `created`/`modified`/`unpublished`), `time[latest]`, `description`;
 *  - `pypi`-formen: `info.name`, `info.version`, `info.summary`, `releases` (nøklene), `releases[version][0].upload_time_iso_8601`, `urls[0].upload_time_iso_8601`.
 * ETT element (siste versjon); alle kjente versjoner er `claims` (kun til primærkilde-verifikasjon, aldri lagret). Store dokumenter avvises allerede av hentingens bytetak.
 */
const META_KEYS: readonly string[] = ["created", "modified", "unpublished"];
const text = (value: unknown): string => (typeof value === "string" ? value : "");

interface Release {
  readonly ecosystem: "npm" | "pypi";
  readonly name: string;
  readonly latest: string;
  readonly description: string;
  /** Uten kutt: kun til innholdsdigesten. */
  readonly fullDescription: string;
  readonly published: unknown;
  readonly versions: readonly string[];
}

function npmRelease(doc: Record<string, unknown>): Release | null {
  const tags = doc["dist-tags"];
  if (typeof doc["name"] !== "string" || !isRecord(tags) || typeof tags["latest"] !== "string") return null;
  const time = isRecord(doc["time"]) ? doc["time"] : {};
  const versions = isRecord(doc["versions"]) ? Object.keys(doc["versions"]) : Object.keys(time).filter((k) => !META_KEYS.includes(k));
  const latest = tags["latest"];
  return { ecosystem: "npm", name: doc["name"], latest, description: cut(doc["description"], RADAR_MAX_RAW_SUMMARY_CHARS), fullDescription: text(doc["description"]), published: Object.hasOwn(time, latest) ? time[latest] : undefined, versions };
}

const firstUpload = (files: unknown): unknown => (Array.isArray(files) && isRecord(files[0]) ? files[0]["upload_time_iso_8601"] : undefined);

function pypiRelease(doc: Record<string, unknown>): Release | null {
  const info = doc["info"];
  if (!isRecord(info) || typeof info["name"] !== "string" || typeof info["version"] !== "string") return null;
  const releases = isRecord(doc["releases"]) ? doc["releases"] : {};
  const latest = info["version"];
  const uploaded = firstUpload(Object.hasOwn(releases, latest) ? releases[latest] : undefined) ?? firstUpload(doc["urls"]);
  const versions = Object.keys(releases);
  return { ecosystem: "pypi", name: info["name"], latest, description: cut(info["summary"], RADAR_MAX_RAW_SUMMARY_CHARS), fullDescription: text(info["summary"]), published: uploaded, versions: versions.includes(latest) ? versions : [...versions, latest] };
}

export const registryJsonAdapter: RadarSourceAdapter = Object.freeze({
  id: "radar-adapter-registry-json",
  version: "1",
  format: "registry_json",
  parse({ body }: RadarAdapterInput): RadarAdapterResult {
    const json = parseBoundedJson(body);
    if (!json.ok) return json.result;
    if (!isRecord(json.value)) return failed("wrong_shape");
    const release = npmRelease(json.value) ?? pypiRelease(json.value);
    if (release === null) return failed("wrong_shape");
    const claim = (version: string): RadarFacts => buildFacts({ ecosystem: release.ecosystem, package: release.name, version });
    const claims = release.versions.slice(-RADAR_MAX_CLAIMS).map(claim).filter((c) => c.package !== undefined && c.version !== undefined);
    const name = cut(release.name, 300);
    const latest = cut(release.latest, 100);
    return {
      error: null,
      entries: [
        {
          // Nøkkelen lagres kun som digest; den bygges av det ukuttede navnet så to emner aldri slås sammen av et kutt.
          key: `${release.ecosystem}|${release.name}`,
          title: `${name} ${latest}`,
          summary: release.description,
          facts: buildFacts({ ecosystem: release.ecosystem, package: release.name, version: release.latest, published: release.published }),
          scan: [name, latest],
          uncut: [release.name, release.latest, release.fullDescription]
        }
      ],
      claims,
      truncated: release.versions.length > RADAR_MAX_CLAIMS,
      unread: [],
      unreadOverflow: false,
      dropped: 0,
      withdrawn: []
    };
  }
});
