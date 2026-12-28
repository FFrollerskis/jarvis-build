import type { RadarAdapterEntry, RadarAdapterInput, RadarAdapterResult, RadarFacts, RadarSourceAdapter } from "@jarvis/contracts";
import { RADAR_MAX_ENTRIES, RADAR_MAX_RAW_SUMMARY_CHARS, RADAR_MAX_RAW_TITLE_CHARS, RADAR_MAX_UNREAD, buildFacts, cut, failed, isRecord, parseBoundedJson, severityOf } from "./bounded.ts";

/**
 * OSV-skjemaet (formatet, ikke en leverandør). NOT VERIFIED mot skjemateksten i dette bygget (verten er ikke nåbar herfra). Feltene som leses og MÅ sjekkes: `id`, `summary`, `details`, `published`, `modified`, `withdrawn`,
 * `affected[].package.{ecosystem,name}`, `affected[].ranges[].type` (`SEMVER`/`ECOSYSTEM`), `.events[].fixed`, `database_specific.severity` (fritt felt i skjemaet) og listeformen `{ "vulns": [...] }`.
 * Ett element per (varsel, pakke, fikset versjon). Ukjente felt ignoreres; feil TYPE i et lest felt avviser hele dokumentet. Et tilbaketrukket varsel (`withdrawn`) gir ingen elementer, men varsel-ID-en meldes (fra HELE
 * lista), så muligheter om det kan erstattes. Alt en grense utelater telles (`dropped`), og hvilke varsler og pakker det gjaldt meldes (`unread`). `severity[]` (CVSS-vektorer) leses ikke og beregnes aldri: oppgir en
 * kilde bare det, er alvorlighetsgraden `unknown`.
 */
const MAX_AFFECTED_PER_RECORD = 20;
const MAX_RANGES = 10;
const MAX_EVENTS = 50;
const MAX_FIXED_PER_PACKAGE = 10;
const MAX_WITHDRAWN = 2_000;

interface Pair {
  readonly ecosystem: string;
  readonly name: string;
  readonly fixed: string | undefined;
}

interface Cap {
  truncated: boolean;
  dropped: number;
  /** Akkurat det grensene utelot av varselpåstander (nøkkelen fjerner dubletter). */
  readonly unread: Map<string, RadarFacts>;
  unreadOverflow: boolean;
}

function drop(cap: Cap, count: number): void {
  if (count <= 0) return;
  cap.truncated = true;
  cap.dropped += count;
}

/** Husker et utelatt varsel (eller én pakke i det). Uten gyldig varsel-ID, eller med en pakke mønstrene avviser, kan ingen påstand peke på det utelatte. */
function leaveOut(cap: Cap, advisory: unknown, pkg?: { readonly ecosystem: string; readonly name: string }): void {
  // Over taket er hele dokumentet uansett ufullstendig: mer arbeid gir ingenting.
  if (cap.unreadOverflow) return;
  const facts = buildFacts({ advisory_id: advisory, ...(pkg === undefined ? {} : { ecosystem: pkg.ecosystem, package: pkg.name }) });
  if (facts.advisory_id === undefined || (pkg !== undefined && (facts.ecosystem === undefined || facts.package === undefined))) return;
  const key = `${facts.advisory_id}|${facts.ecosystem ?? ""}|${facts.package ?? ""}`;
  if (cap.unread.has(key)) return;
  if (cap.unread.size >= RADAR_MAX_UNREAD) cap.unreadOverflow = true;
  else cap.unread.set(key, facts);
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const isWithdrawn = (record: unknown): record is Record<string, unknown> => isRecord(record) && typeof record["withdrawn"] === "string";

function records(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return null;
  if (Array.isArray(value["vulns"])) return value["vulns"];
  return typeof value["id"] === "string" ? [value] : null;
}

/** Fiksede versjoner fra SEMVER-/ECOSYSTEM-områder (GIT-områder er commit-hasher og brukes ikke). `cut` = lista er ufullstendig. */
function fixedVersions(affected: Record<string, unknown>, cap: Cap): { versions: string[]; cut: boolean } {
  const out: string[] = [];
  const before = cap.dropped;
  const all: unknown[] = Array.isArray(affected["ranges"]) ? affected["ranges"] : [];
  const ranges = all.filter((r): r is Record<string, unknown> => isRecord(r) && (r["type"] === "SEMVER" || r["type"] === "ECOSYSTEM"));
  drop(cap, ranges.length - MAX_RANGES);
  for (const range of ranges.slice(0, MAX_RANGES)) {
    const events: unknown[] = Array.isArray(range["events"]) ? range["events"] : [];
    drop(cap, events.length - MAX_EVENTS);
    for (const event of events.slice(0, MAX_EVENTS)) {
      const fixed = isRecord(event) ? event["fixed"] : undefined;
      if (typeof fixed !== "string" || out.includes(fixed)) continue;
      if (out.length >= MAX_FIXED_PER_PACKAGE) drop(cap, 1);
      else out.push(fixed);
    }
  }
  return { versions: out, cut: cap.dropped > before };
}

/** Pakkene et varsel berører (én per fikset versjon); `null` = feil type i et lest felt. */
function affectedPairs(record: Record<string, unknown>, cap: Cap): Pair[] | null {
  const affected = record["affected"] === undefined ? [] : record["affected"];
  if (!Array.isArray(affected)) return null;
  drop(cap, affected.length - MAX_AFFECTED_PER_RECORD);
  // Pakkene forbi taket meldes som utelatt; kan en oppføring ikke leses, gjelder utelatelsen hele varselet.
  for (const item of affected.slice(MAX_AFFECTED_PER_RECORD)) {
    const pkg = isRecord(item) ? item["package"] : null;
    if (pkg === undefined) continue;
    leaveOut(cap, record["id"], isRecord(pkg) && typeof pkg["ecosystem"] === "string" && typeof pkg["name"] === "string" ? { ecosystem: pkg["ecosystem"], name: pkg["name"] } : undefined);
  }
  const pairs: Pair[] = [];
  for (const item of affected.slice(0, MAX_AFFECTED_PER_RECORD)) {
    if (!isRecord(item)) return null;
    const pkg = item["package"];
    if (pkg === undefined) continue;
    if (!isRecord(pkg) || typeof pkg["ecosystem"] !== "string" || typeof pkg["name"] !== "string") return null;
    const fixed = fixedVersions(item, cap);
    if (fixed.cut) leaveOut(cap, record["id"], { ecosystem: pkg["ecosystem"], name: pkg["name"] });
    for (const version of fixed.versions.length === 0 ? [undefined] : fixed.versions) pairs.push({ ecosystem: pkg["ecosystem"], name: pkg["name"], fixed: version });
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
    const cap: Cap = { truncated: false, dropped: 0, unread: new Map(), unreadOverflow: false };
    // Tilbaketrekkinger leses av HELE lista (også forbi elementtaket): ellers ville gamle muligheter bli stående.
    const withdrawn = new Set<string>();
    for (const record of list) {
      if (!isWithdrawn(record)) continue;
      const advisory = buildFacts({ advisory_id: record["id"] }).advisory_id;
      if (advisory === undefined) continue;
      if (withdrawn.size >= MAX_WITHDRAWN) drop(cap, 1);
      else withdrawn.add(advisory);
    }
    for (const record of list.slice(RADAR_MAX_ENTRIES)) {
      if (isWithdrawn(record)) continue;
      drop(cap, 1);
      if (isRecord(record)) leaveOut(cap, record["id"]);
    }
    const entries: RadarAdapterEntry[] = [];
    for (const record of list.slice(0, RADAR_MAX_ENTRIES)) {
      if (!isRecord(record) || typeof record["id"] !== "string") return failed("wrong_shape");
      if (isWithdrawn(record)) continue;
      const pairs = affectedPairs(record, cap);
      if (pairs === null) return failed("wrong_shape");
      // Kuttet ÉN gang per varsel: alle elementene deler de samme strengene (sonen sjekker hver delt tekst bare én gang).
      const rawId = record["id"];
      const id = cut(rawId, 200);
      const summary = cut(record["summary"], RADAR_MAX_RAW_TITLE_CHARS);
      const details = cut(record["details"], RADAR_MAX_RAW_SUMMARY_CHARS);
      const severity = severityOf(isRecord(record["database_specific"]) ? record["database_specific"]["severity"] : undefined);
      const published = record["published"] ?? record["modified"];
      // Nøkkelen er (varsel, pakke); fikset versjon tas med KUN når varselet har flere for samme pakke (ellers ville en rettet versjon gi et nytt emne og la den gamle muligheten stå åpen).
      const perPackage: Record<string, number> = Object.create(null) as Record<string, number>;
      for (const pair of pairs) {
        const pkg = `${pair.ecosystem}|${pair.name}`;
        perPackage[pkg] = (perPackage[pkg] ?? 0) + 1;
      }
      const all: Array<Pair | null> = pairs.length === 0 ? [null] : pairs;
      const room = Math.max(0, RADAR_MAX_ENTRIES - entries.length);
      drop(cap, all.length - room);
      for (const pair of all.slice(room)) leaveOut(cap, rawId, pair ?? undefined);
      for (const pair of all.slice(0, room)) {
        const pkg = pair === null ? "" : `${pair.ecosystem}|${pair.name}`;
        entries.push({
          // Nøkkelen lagres kun som digest; den bygges av de ukuttede verdiene så to emner aldri slås sammen av et kutt.
          key: pair === null ? rawId : (perPackage[pkg] ?? 0) > 1 ? `${rawId}|${pkg}|${pair.fixed ?? ""}` : `${rawId}|${pkg}`,
          title: summary !== "" ? summary : id,
          summary: details,
          facts: buildFacts({
            advisory_id: rawId,
            severity,
            published,
            ...(pair === null ? {} : { ecosystem: pair.ecosystem, package: pair.name, version: pair.fixed })
          }),
          scan: pair === null ? [id] : [id, cut(pair.ecosystem, 80), cut(pair.name, 300)],
          uncut: [text(record["summary"]), text(record["details"]), rawId, ...(pair === null ? [] : [pair.ecosystem, pair.name, pair.fixed ?? ""])]
        });
      }
    }
    return { error: null, entries, claims: [], truncated: cap.truncated, unread: [...cap.unread.values()], unreadOverflow: cap.unreadOverflow, dropped: cap.dropped, withdrawn: [...withdrawn] };
  }
});
