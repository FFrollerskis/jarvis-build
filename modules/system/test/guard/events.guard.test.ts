import { describe, expect, it } from "vitest";
import { componentEvents, declaredEventTypes, eventDigestLines, eventEvidence, eventViolations, type EventInput, type EventRegister, type EventWaiver } from "../support/event-rules.ts";
import { unwiredFiles } from "../support/unwired-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";
import { repoView, syntheticView } from "../support/wiring-graph.ts";
import { SYNTHETIC_RULES, syntheticWaiver } from "../support/synthetic.ts";

/**
 * WP-CRIT1 AC6: hver deklarert hendelsestype har produsent OG konsument i kjørende kode, ellers en waiver per side i `config/system/event-waivers.json`.
 * Hvert regelbrudd har et rødbevis mot et SYNTETISK repo i minnet, så rødbevisene avhenger verken av dagens rader, av datoen eller av hvilke typer som har en skriver i dag.
 */
// WP-CI1b: `CorrectionReceived` har fått en produsent i drift (eierrettelsen), så produsent-unntaket er borte: 49 -> 48.
// WP-DX1b: `TaskCompleted` har fått produsent (køens terminalkrok) og konsument (ci.experience-ledger): 48 -> 46.
const PINNED = {
  waivedSides: 46,
  digest: "90ef95d880a40e92aab1f52422895352d6209dd52fd612924c23d96fa229733a"
};

const register = readConfig<EventRegister>("event-waivers.json");

describe("AC6: hendelsestyper (ekte kilder)", () => {
  it("ingen brudd: hver deklarert type har produsent og konsument eller en gyldig waiver", () => {
    const view = repoView();
    const violations = eventViolations({ view, reached: unwiredFiles(view).reached, declared: declaredEventTypes(), register, rules: { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners: knownOwnerWps() } });
    expect(violations).toEqual([]);
  });

  it("vakten ser ekte typer og en ekte produsent (ingen tom kontroll)", () => {
    const view = repoView();
    const declared = declaredEventTypes();
    expect(declared.length).toBeGreaterThanOrEqual(28);
    expect(eventEvidence(view, unwiredFiles(view).reached, declared).producers.size).toBeGreaterThan(0);
  });

  it("antall og fingeravtrykk er pinnet (kan bare gå ned)", () => {
    expect(register.waivers.reduce((n, w) => n + w.types.length, 0)).toBe(PINNED.waivedSides);
    expect(digestOf(eventDigestLines(register))).toBe(PINNED.digest);
  });
});

const WRITER = "modules/zz/src/writer.ts";
const READER = "modules/zz/src/reader.ts";
const TYPES = "modules/zz/src/types.ts";
const BOTH_MISSING = ["event_no_producer:ZzAlpha", "event_no_consumer:ZzAlpha"];
const writer = (call = 'w.append("ZzAlpha")', head = ""): Record<string, string> => ({ [WRITER]: `${head}export const zzWrite = (w: EventWriter): void => { ${call}; };\n` });
const reader = (sql = "SELECT * FROM events WHERE type = $1", value = '"ZzAlpha"', head = ""): Record<string, string> => ({ [READER]: `${head}export const zzRead = (db: Db) => db.query("${sql}", [${value}]);\n` });
const rows = (...waivers: EventWaiver[]): EventRegister => ({ schema_version: "1.0.0", waivers });
const waive = (side: EventWaiver["side"], change: Partial<EventWaiver> = {}): EventWaiver => ({ id: `zz-${side}`, side, types: ["ZzAlpha"], ...syntheticWaiver(), ...change });
function run(files: Record<string, string>, extra: Partial<EventInput> = {}): string[] {
  const view = syntheticView(files);
  return eventViolations({ view, reached: new Set(view.files), declared: ["ZzAlpha"], register: rows(), rules: SYNTHETIC_RULES, ...extra });
}
const NO_PRODUCER = ["event_no_producer:ZzAlpha"];
const NO_CONSUMER = ["event_no_consumer:ZzAlpha"];

describe("AC6: rødbevis: hva som teller som produsent og konsument", () => {
  it("uten skriver og leser mangler begge sider; en skriver og en leser dekker dem", () => {
    expect(run({})).toEqual(BOTH_MISSING);
    expect(run({ ...writer(), ...reader() })).toEqual([]);
    expect(run(writer())).toEqual(NO_CONSUMER);
    expect(run(reader())).toEqual(NO_PRODUCER);
  });

  it("appendEventV2 og consumeEvents er like gode markører, og en fil som ikke er nådd teller ikke", () => {
    expect(run({ [WRITER]: 'export const w = () => appendEventV2("ZzAlpha");\n', [READER]: 'export const r = () => consumeEvents("ZzAlpha");\n' })).toEqual([]);
    expect(run({ ...writer(), ...reader() }, { reached: new Set([WRITER]) })).toEqual(NO_CONSUMER);
  });

  it("en ren opprydding, utkommentert SQL og en annen tabell er ikke konsum; public.events og lesing i en annen opprydding er det", () => {
    for (const sql of ["DELETE FROM events WHERE type = $1", "DELETE FROM public.events WHERE id IN (SELECT id FROM events WHERE old)", "SELECT 1 -- FROM events", "SELECT /* FROM events */ 1", "SELECT * FROM events_archive WHERE type = $1", "INSERT INTO events (type) VALUES ($1)", "varsel hentet from events i natt"]) {
      expect(run({ ...writer(), ...reader(sql) }), sql).toEqual(NO_CONSUMER);
    }
    for (const sql of ["SELECT * FROM public.events WHERE type = $1", "DELETE FROM queue WHERE id IN (SELECT id FROM events WHERE type = $1)", "DELETE FROM events WHERE type = $1 RETURNING payload", "DELETE FROM events WHERE old; SELECT * FROM events WHERE type = $1"]) {
      expect(run({ ...writer(), ...reader(sql) }), sql).toEqual([]);
    }
  });

  it("SQL i en mal med innsettinger leses som én tekst, ikke bit for bit", () => {
    const templated = (sql: string): Record<string, string> => ({ [READER]: `export const zzRead = (db: Db, x: string) => db.query(\`${sql}\`, ["ZzAlpha"]);\n` });
    expect(run({ ...writer(), ...templated("SELECT * FROM events WHERE tenant = ${x} AND type = $1") })).toEqual([]);
    expect(run({ ...writer(), ...templated("DELETE FROM events WHERE id = ${x} RETURNING payload") })).toEqual([]);
    expect(run({ ...writer(), ...templated("DELETE FROM events WHERE id IN (${x}) AND id IN (SELECT id FROM events WHERE old)") })).toEqual(NO_CONSUMER);
  });

  it("et navn som ligner typen beviser ingenting: typen må stå som tekst eller komme fra en importert konstant", () => {
    expect(run({ ...writer("const ZzAlpha = 1; w.append(ZzAlpha)"), ...reader() })).toEqual(NO_PRODUCER);
    // En del av en mal bygger en annen tekst enn typen.
    expect(run({ ...writer("w.append(`ZzAlpha${x}`)"), ...reader() })).toEqual(NO_PRODUCER);
  });

  it("en lokal konstant i en ren konsument gjør ikke en skriver andre steder til produsent", () => {
    // Konsumenten filtrerer loggen med `const type = ...`; skriveren bruker tilfeldigvis et felt med samme navn.
    const consumer = { [READER]: 'export const zzRead = (db: Db) => { const type = "ZzAlpha"; return db.query("SELECT * FROM events WHERE type = $1", [type]); };\n' };
    expect(run({ ...writer("w.append(event.type)"), ...consumer })).toEqual(NO_PRODUCER);
  });

  it("en eksportert konstant teller når den importeres: direkte, as const, gjennom export { } og re-eksporter, og via et navnerom", () => {
    const head = (specifier: string, name = "ZZ"): string => `import { ${name} } from "${specifier}";\n`;
    const cases: Array<[string, Record<string, string>]> = [
      ["direkte", { [TYPES]: 'export const ZZ = "ZzAlpha";\n', ...writer("w.append(ZZ)", head("./types.ts")) }],
      ["as const", { [TYPES]: 'export const ZZ = "ZzAlpha" as const;\n', ...writer("w.append(ZZ)", head("./types.ts")) }],
      ["export { }", { [TYPES]: 'const ZZ = "ZzAlpha";\nexport { ZZ };\n', ...writer("w.append(ZZ)", head("./types.ts")) }],
      ["export *", { [TYPES]: 'export const ZZ = "ZzAlpha";\n', "modules/zz/src/index.ts": 'export * from "./types.ts";\n', ...writer("w.append(ZZ)", head("./index.ts")) }],
      ["omdøpt re-eksport", { [TYPES]: 'export const ZZ = "ZzAlpha";\n', "modules/zz/src/index.ts": 'export { ZZ as ZZ2 } from "./types.ts";\n', ...writer("w.append(ZZ2)", head("./index.ts", "ZZ2")) }],
      ["import videre", { [TYPES]: 'export const ZZ = "ZzAlpha";\n', "modules/zz/src/relay.ts": 'import { ZZ } from "./types.ts";\nexport { ZZ };\n', ...writer("w.append(ZZ)", head("./relay.ts")) }],
      ["navnerom", { [TYPES]: 'export const ZZ = "ZzAlpha";\n', ...writer("w.append(names.ZZ)", 'import * as names from "./types.ts";\n') }]
    ];
    for (const [name, files] of cases) expect(run({ ...files, ...reader() }), name).toEqual([]);
  });

  it("en konstant som ikke er importert (eller bare som type, eller via et sideeffekt-import) teller ikke", () => {
    const types = { [TYPES]: 'export const ZZ = "ZzAlpha";\n' };
    for (const [name, head, call] of [
      ["ikke importert", "", "const ZZ = other(); w.append(ZZ)"],
      ["type-import", 'import type { ZZ } from "./types.ts";\n', "w.append(x as typeof ZZ)"],
      ["sideeffekt-import", 'import "./types.ts";\n', "w.append(ZZ)"],
      ["annet navn", 'import { OTHER } from "./types.ts";\n', "w.append(OTHER)"],
      ["lokalt navn lik en konstant i en importert modul", 'import { OTHER } from "./types.ts";\n', "const ZZ = other(); w.append(ZZ, OTHER)"]
    ] as const) {
      expect(run({ ...types, ...writer(call, head), ...reader() }), name).toEqual(NO_PRODUCER);
    }
    // En ikke-eksportert konstant i en tønne skygger ikke for den eksporterte: verdien som faktisk importeres er en annen.
    const shadow = { [TYPES]: 'export const ZZ = "zz-other";\n', "modules/zz/src/index.ts": 'const ZZ = "ZzAlpha";\nexport * from "./types.ts";\nvoid ZZ;\n' };
    expect(run({ ...shadow, ...writer("w.append(ZZ)", 'import { ZZ } from "./index.ts";\n'), ...reader() })).toEqual(NO_PRODUCER);
  });
});

describe("AC6: rødbevis: waivere og deklarasjoner", () => {
  it("en waiver dekker en manglende side, og blir foreldet når siden får kode", () => {
    expect(run(reader(), { register: rows(waive("producer")) })).toEqual([]);
    expect(run({ ...writer(), ...reader() }, { register: rows(waive("producer")) })).toEqual(["event_waiver_stale:ZzAlpha:producer"]);
    expect(run(writer(), { register: rows(waive("consumer")) })).toEqual([]);
  });

  it("uekte waiver-rader feller: ukjent type, dobbel, utløpt, ukjent eier, feil side, tom rad og skjema", () => {
    expect(run(reader(), { register: rows(waive("producer", { types: ["ZzAlpha", "Finnes.Ikke"] })) })).toEqual(["waiver_unknown_event:zz-producer:Finnes.Ikke"]);
    expect(run(reader(), { register: rows(waive("producer"), waive("producer", { id: "kopi" })) })).toEqual(["waiver_duplicate_event:ZzAlpha:producer"]);
    expect(run({}, { register: rows(waive("producer", { id: "lik" }), waive("consumer", { id: "lik" })) })).toEqual(["waiver_duplicate_id:lik"]);
    expect(run(reader(), { register: rows(waive("producer", { expires: "2026-06-14" })) })).toEqual(["waiver_expired:zz-producer:2026-06-14"]);
    expect(run(reader(), { register: rows(waive("producer", { owner_wp: "WP-ZZ9" })) })).toEqual(["waiver_owner_unknown:zz-producer:WP-ZZ9"]);
    expect(run(reader(), { register: rows(waive("producer"), waive("consumer", { id: "rar", side: "both" as never, types: [] })) })).toEqual(["waiver_bad_side:rar", "waiver_empty:rar"]);
    expect(run(reader(), { register: { ...rows(waive("producer")), schema_version: "9" } })).toEqual(["schema_version:9"]);
  });

  it("uten waiveren meldes den manglende siden", () => {
    expect(run({ ...writer(), ...reader() }, { declared: ["ZzAlpha", "ZzBeta"] })).toEqual(["event_no_producer:ZzBeta", "event_no_consumer:ZzBeta"]);
  });

  it("en hendelsestype bare programindeksen kjenner (events_out/events_in) er deklarert og må dekkes", () => {
    const declared = declaredEventTypes([...componentEvents(), { events_out: [{ type: "ZzFromIndexOut" }], events_in: ["ZzFromIndexIn"] }]);
    expect(declared).toContain("ZzFromIndexOut");
    expect(declared).toContain("ZzFromIndexIn");
  });

  it("pinnen biter: en forlenget, ny eller byttet rad gir et annet fingeravtrykk", () => {
    const base = digestOf(eventDigestLines(rows(waive("producer"))));
    for (const change of [{ expires: "2027-01-01" }, { side: "consumer" as const }, { types: ["ZzAlpha", "ZzBeta"] }, { owner_wp: "UNASSIGNED" }]) {
      expect(digestOf(eventDigestLines(rows(waive("producer", change)))), JSON.stringify(change)).not.toBe(base);
    }
  });
});
