import { describe, expect, it } from "vitest";
import { componentEvents, declaredEventTypes, eventDigestLines, eventEvidence, eventViolations, type EventInput, type EventRegister, type EventWaiver } from "../support/event-rules.ts";
import { unwiredFiles } from "../support/unwired-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";
import { repoView, type RepoView } from "../support/wiring-graph.ts";

/**
 * WP-CRIT1 AC6: hver deklarert hendelsestype har produsent OG konsument i kjørende kode, ellers en waiver per side i `config/system/event-waivers.json`.
 * Hvert regelbrudd har et rødbevis mot en bevisst brutt kopi i minnet.
 */
const PINNED = {
  waivedSides: 51,
  digest: "9e5eef9e479bee49b581a8ceeedeb85aca37242665a871f1d24f123a0e85d1e0"
};

const register = readConfig<EventRegister>("event-waivers.json");
const owners = knownOwnerWps();
const declared = declaredEventTypes();
const rules = { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners };
const base = repoView();
const reachedBase = unwiredFiles(base).reached;

function input(overrides: Partial<EventInput> = {}): EventInput {
  return { view: base, reached: reachedBase, declared, register, rules, ...overrides };
}
const violations = (overrides: Partial<EventInput> = {}): string[] => eventViolations(input(overrides));
const broken = (overlay: Record<string, string>): { view: RepoView; reached: ReadonlySet<string> } => {
  const view = repoView(overlay);
  return { view, reached: unwiredFiles(view).reached };
};
const patch = (id: string, change: Partial<EventWaiver>): EventRegister => ({ ...register, waivers: register.waivers.map((w) => (w.id === id ? { ...w, ...change } : w)) });
const COUNCIL = "modules/model-gateway/src/council.ts";

describe("AC6: hendelsestyper (ekte kilder)", () => {
  it("ingen brudd: hver deklarert type har produsent og konsument eller en gyldig waiver", () => {
    expect(violations()).toEqual([]);
  });

  it("deklarasjonene er de 28 kjente, og rådets typer har en ekte produsent (ingen tom kontroll)", () => {
    expect(declared.length).toBeGreaterThanOrEqual(28);
    const { producers, consumers } = eventEvidence(base, reachedBase, declared);
    expect(producers.get("council_round_1")).toEqual([COUNCIL]);
    expect(consumers.size).toBe(0);
  });

  it("antall og fingeravtrykk er pinnet (kan bare gå ned)", () => {
    expect(register.waivers.reduce((n, w) => n + w.types.length, 0)).toBe(PINNED.waivedSides);
    expect(digestOf(eventDigestLines(register))).toBe(PINNED.digest);
  });
});

describe("AC6: rødbevis", () => {
  it("en ny deklarert type uten produsent og konsument feller på begge sider", () => {
    expect(violations({ declared: [...declared, "ZzNewEvent"] })).toEqual(["event_no_producer:ZzNewEvent", "event_no_consumer:ZzNewEvent"]);
  });

  it("en hendelsestype bare programindeksen kjenner (events_out/events_in) er deklarert og må dekkes", () => {
    const withExtra = declaredEventTypes([...componentEvents(), { events_out: [{ type: "ZzFromIndexOut" }], events_in: ["ZzFromIndexIn"] }]);
    expect(withExtra.filter((type) => !declared.includes(type))).toEqual(["ZzFromIndexIn", "ZzFromIndexOut"]);
    expect(violations({ declared: withExtra })).toEqual(["event_no_producer:ZzFromIndexIn", "event_no_consumer:ZzFromIndexIn", "event_no_producer:ZzFromIndexOut", "event_no_consumer:ZzFromIndexOut"]);
  });

  it("forsvinner den eneste produsentens literal, meldes typen uten produsent", () => {
    const view = broken({ [COUNCIL]: base.read(COUNCIL).replaceAll('"council_round_2"', '"council_round_two"') });
    expect(violations(view)).toEqual(["event_no_producer:council_round_2"]);
  });

  it("kobles en konsument, er waiveren foreldet", () => {
    const main = "apps/api/src/main.ts";
    const view = broken({ [main]: `import { consumeEvents } from "@jarvis/core";\nvoid consumeEvents;\nconst zz = "TaskCompleted";\n${base.read(main)}` });
    expect(violations(view)).toEqual(["event_waiver_stale:TaskCompleted:consumer"]);
  });

  it("en konsument som leser FROM events teller, og en eksportert konstant teller som typenavn", () => {
    const reader = "modules/core/src/services/zz-reader.ts";
    const constant = "packages/contracts/src/zz-constant.ts";
    const main = "apps/api/src/main.ts";
    const view = broken({
      [constant]: 'export const ZZ_TYPE = "ZzNewEvent";\n',
      [reader]: 'import { ZZ_TYPE } from "../../../../packages/contracts/src/zz-constant.ts";\nexport const zzSql = `SELECT 1 FROM events WHERE type = $1`;\nexport const zzType = ZZ_TYPE;\n',
      [main]: `import { zzSql, zzType } from "../../../modules/core/src/services/zz-reader.ts";\nvoid zzSql;\nvoid zzType;\n${base.read(main)}`
    });
    expect(violations({ ...view, declared: [...declared, "ZzNewEvent"] })).toEqual(["event_no_producer:ZzNewEvent"]);
  });

  it("uekte waiver-rader feller vakten: ukjent type, dobbel, utløpt, ukjent eier", () => {
    expect(violations({ register: patch("call-producers", { types: ["CRMOutcome", "CallCompleted", "Finnes.Ikke"] }) })).toEqual(["waiver_unknown_event:call-producers:Finnes.Ikke"]);
    expect(violations({ register: patch("call-producers", { types: ["CallCompleted", "CallCompleted", "CRMOutcome"] }) })).toEqual(["waiver_duplicate_event:CallCompleted:producer"]);
    expect(violations({ rules: { ...rules, today: "2028-01-01" } }).filter((v) => !v.startsWith("waiver_expired:"))).toEqual([]);
    expect(violations({ rules: { ...rules, today: "2027-07-01" } })).toContain("waiver_expired:dx-producers:2027-06-30");
    expect(violations({ register: patch("dx-producers", { owner_wp: "WP-DX9" }) })).toEqual(["waiver_owner_unknown:dx-producers:WP-DX9"]);
    expect(violations({ register: patch("dx-producers", { side: "both" as never }) })).toContain("waiver_bad_side:dx-producers");
    expect(violations({ register: { ...register, waivers: register.waivers.filter((w) => w.id !== "dx-producers") } })).toEqual(["event_no_producer:CorrectionReceived", "event_no_producer:TaskCompleted"]);
  });

  it("pinnen biter: en forlenget waiver gir et annet fingeravtrykk", () => {
    expect(digestOf(eventDigestLines(patch("dx-producers", { expires: "2027-12-31" })))).not.toBe(PINNED.digest);
  });
});
