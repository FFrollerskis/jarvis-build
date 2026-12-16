import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OUTCOME_LEARNABLE_SPACES,
  type OutcomeLearnableSpace,
  type OutcomeLedgerCounts,
  type OutcomeLedgerReader,
  type OutcomeReadScope,
  type OutcomeRecorderPort
} from "@jarvis/contracts";
import { PgOutcomeLedgerReader } from "@jarvis/outcome-ledger";
import type pg from "pg";
import type { EvolutionContext } from "../src/evolution-source.ts";
import {
  MAX_CLAIM_LINES,
  OUTCOME_LEDGER_FLAG,
  OUTCOME_LEDGER_OFF,
  OutcomeLedgerConfigError,
  outcomeLedgerConfigProblems,
  outcomeLedgerOrExit,
  outcomeLedgerSection,
  startOutcomeLedger
} from "../src/outcome-ledger-wiring.ts";

/**
 * WP-EV11 punkt 8 (enhetsnivå, uten database): flagget (eksakt `on`; usatt, tom og `off` er AV; alt annet nekter oppstart med en fast kode og aldri verdien), AV-objektet (fryst, ingen lesing, ingen logg), PÅ-oppstarten (oppstartslesingen mot lageret) og seksjonen EV-11 (ett `counts()`-kall per lærbare rom,
 * aldri summert på tvers, aldri radinnhold). Kjøretidsbeviset mot ekte Postgres er `wpev11-flow-db.test.ts`.
 */
const NO_POOL = new Proxy({}, { get: () => { throw new Error("pool_touched"); } }) as unknown as pg.Pool;

const emptyCounts = (over: Partial<OutcomeLedgerCounts> = {}): OutcomeLedgerCounts => ({
  experiments_by_status: { registered: 0, running: 0, closed: 0, aborted: 0 }, decisions: 0, actions: 0, observations: 0, claims_by_domain_method: [], last_registered_at: null, truncated: false, ...over
});
const claims = (over: Partial<OutcomeLedgerCounts["claims_by_domain_method"][number]["claims"]> = {}): OutcomeLedgerCounts["claims_by_domain_method"][number]["claims"] => ({ improved: 0, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0, ...over });

interface FakeReader extends OutcomeLedgerReader {
  readonly scopes: OutcomeReadScope[];
}
function fakeReader(bySpace: Partial<Record<OutcomeLearnableSpace, OutcomeLedgerCounts | Error>> = {}): FakeReader {
  const scopes: OutcomeReadScope[] = [];
  return {
    scopes,
    counts: async (scope: OutcomeReadScope): Promise<OutcomeLedgerCounts> => {
      scopes.push(scope);
      const found = bySpace[scope.memory_space_id];
      if (found instanceof Error) throw found;
      return found ?? emptyCounts();
    },
    decisionTree: async () => { throw new Error("decisionTree_must_not_be_called"); },
    listByCursor: async () => { throw new Error("listByCursor_must_not_be_called"); },
    trackRecord: async () => { throw new Error("trackRecord_must_not_be_called"); }
  };
}
const NO_RECORDER = new Proxy({}, { get: () => { throw new Error("recorder_touched"); } }) as unknown as OutcomeRecorderPort;

const ctx = (tenantId = "tenant-ev11-section"): EvolutionContext => ({ pool: { query: async () => { throw new Error("pool_touched"); } }, tenantId, now: new Date("2026-12-16T10:00:00.000Z"), env: {}, deps: {} as never, shared: {} });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("flagget: eksakt `on`, usatt/tom/off er AV, alt annet er en ukjent verdi", () => {
  it("AV-formene gir aldri et problem, heller ikke med en ugyldig oppbevaringsverdi (den kontrolleres kun når flagget er PÅ)", () => {
    for (const raw of [undefined, "", "off"]) {
      expect(outcomeLedgerConfigProblems({ [OUTCOME_LEDGER_FLAG]: raw }), String(raw)).toEqual([]);
      expect(outcomeLedgerConfigProblems({ [OUTCOME_LEDGER_FLAG]: raw, JARVIS_EV_OUTCOME_RETENTION_DAYS: "abc" }), `${String(raw)} + ugyldig oppbevaring`).toEqual([]);
    }
    expect(outcomeLedgerConfigProblems({})).toEqual([]);
  });

  it("alle andre verdier enn `off`, tom og `on` er en ukjent verdi (ingen stille AV): store/små bokstaver, blanke, true/1/yes, observe/enforce", () => {
    for (const raw of ["On", "ON", "oN", "OFF", "Off", " on", "on ", " off", "off ", "true", "1", "0", "false", "yes", "enabled", "observe", "enforce", "onn", "o n", "\ton", "on\n", "-"]) {
      expect(outcomeLedgerConfigProblems({ [OUTCOME_LEDGER_FLAG]: raw }), JSON.stringify(raw)).toEqual(["ev11_flag_invalid"]);
    }
  });

  it("PÅ: oppbevaringsgrensen er tom (365) eller et heltall 30-3650; alt annet er en ugyldig oppbevaringsverdi", () => {
    const on = (days: string | undefined) => outcomeLedgerConfigProblems({ [OUTCOME_LEDGER_FLAG]: "on", ...(days === undefined ? {} : { JARVIS_EV_OUTCOME_RETENTION_DAYS: days }) });
    for (const ok of [undefined, "", "   ", "30", "365", "3650", " 90 ", "0090"]) expect(on(ok), JSON.stringify(ok)).toEqual([]);
    for (const bad of ["29", "3651", "0", "-30", "+365", "1e3", "0x1F", "abc", "36 5", "365.5", "99999", "٣٦٥", "365days"]) expect(on(bad), JSON.stringify(bad)).toEqual(["ev11_retention_days_invalid"]);
  });

  it("feilen bærer kun problemkodene (aldri verdien)", () => {
    const err = new OutcomeLedgerConfigError(["ev11_flag_invalid"]);
    expect(err.message).toBe("ev11_config_invalid: ev11_flag_invalid");
    expect(err.name).toBe("OutcomeLedgerConfigError");
    expect(err.problems).toEqual(["ev11_flag_invalid"]);
  });
});

describe("AV: frosset, ingen lesing, ingen logg, ingen seksjon", () => {
  it.each([undefined, "", "off"])("flagget %j gir det frosne AV-objektet uten å røre databasen eller skrive en eneste logglinje", async (raw) => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    const env = raw === undefined ? {} : { [OUTCOME_LEDGER_FLAG]: raw };
    const runtime = await startOutcomeLedger({ pool: NO_POOL, processKind: "api", env, recorder: NO_RECORDER, reader: fakeReader() });
    expect(runtime).toBe(OUTCOME_LEDGER_OFF);
    expect(Object.isFrozen(runtime)).toBe(true);
    expect(runtime.enabled).toBe(false);
    expect(runtime.section).toBeUndefined();
    expect(runtime.retention_days).toBeNull();
    const summary = await runtime.runSweep();
    expect(summary).toMatchObject({ tenants: 0, failed_tenants: 0, candidates: 0, projected: 0, skipped: {}, rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 } });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("AV leser aldri porten: heller ikke oppstartslesingen (leseren som injiseres kalles ikke)", async () => {
    const reader = fakeReader();
    await startOutcomeLedger({ pool: NO_POOL, processKind: "api", env: { [OUTCOME_LEDGER_FLAG]: "off" }, reader, recorder: NO_RECORDER });
    expect(reader.scopes).toEqual([]);
  });

  it("`outcomeLedgerOrExit` med AV returnerer AV-objektet uten å avslutte prosessen", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit_called"); }) as never);
    await expect(outcomeLedgerOrExit(NO_POOL, "api", {})).resolves.toBe(OUTCOME_LEDGER_OFF);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("ukjent verdi og ugyldig oppbevaring nekter oppstart med en fast kode", () => {
  it("`startOutcomeLedger` kaster `OutcomeLedgerConfigError` FØR noe leses (også når verdien ville blitt tolket som AV av en slurvete parser)", async () => {
    const reader = fakeReader();
    for (const raw of ["On", "true", "1", "enforce", " on"]) {
      await expect(startOutcomeLedger({ pool: NO_POOL, processKind: "api", env: { [OUTCOME_LEDGER_FLAG]: raw }, reader, recorder: NO_RECORDER }), raw).rejects.toBeInstanceOf(OutcomeLedgerConfigError);
    }
    await expect(startOutcomeLedger({ pool: NO_POOL, processKind: "api", env: { [OUTCOME_LEDGER_FLAG]: "on", JARVIS_EV_OUTCOME_RETENTION_DAYS: "29" }, reader, recorder: NO_RECORDER })).rejects.toBeInstanceOf(OutcomeLedgerConfigError);
    expect(reader.scopes).toEqual([]);
  });

  it("`outcomeLedgerOrExit`: kode 1, kun den faste koden og et hint i loggen - aldri verdien (heller ikke en sensitiv-aktig verdi)", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${String(code)}`); }) as never);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line?: unknown) => { errors.push(String(line)); });
    const distinctive = "Enabled-Xyz-123-hunter2";
    await expect(outcomeLedgerOrExit(NO_POOL, "api", { [OUTCOME_LEDGER_FLAG]: distinctive })).rejects.toThrow("exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toHaveLength(1);
    const line = JSON.parse(errors[0] as string) as { msg: string; problems: string[]; hint: string };
    expect(line.msg).toBe("ev11_outcomes_config_invalid_refusing_to_start");
    expect(line.problems).toEqual(["ev11_flag_invalid"]);
    expect(errors[0]).not.toContain(distinctive);
    expect(errors[0]).not.toContain("hunter2");
  });

  it("ugyldig oppbevaring med flagget PÅ nekter oppstart og gjengir ikke verdien", async () => {
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${String(code)}`); }) as never);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line?: unknown) => { errors.push(String(line)); });
    await expect(outcomeLedgerOrExit(NO_POOL, "api", { [OUTCOME_LEDGER_FLAG]: "on", JARVIS_EV_OUTCOME_RETENTION_DAYS: "7777777" })).rejects.toThrow("exit:1");
    expect(JSON.parse(errors[0] as string).problems).toEqual(["ev11_retention_days_invalid"]);
    expect(errors[0]).not.toContain("7777777");
  });
});

describe("PÅ: oppstartslesingen og runtime", () => {
  it("leser lageret ÉN gang med en tenant som ikke finnes (rom business), logger en fast linje og gir seksjonen og jobben", async () => {
    const reader = fakeReader();
    const lines: Array<Record<string, unknown>> = [];
    const runtime = await startOutcomeLedger({ pool: NO_POOL, processKind: "api", env: { [OUTCOME_LEDGER_FLAG]: "on", JARVIS_EV_OUTCOME_RETENTION_DAYS: "90" }, reader, recorder: NO_RECORDER, log: (l) => lines.push(l) });
    expect(runtime.enabled).toBe(true);
    expect(runtime.retention_days).toBe(90);
    expect(typeof runtime.section).toBe("function");
    expect(typeof runtime.runSweep).toBe("function");
    expect(reader.scopes).toEqual([{ tenant_id: "ev11-startup-probe", memory_space_id: "business" }]);
    expect(lines).toEqual([{ msg: "ev11_outcomes_enabled", process: "api", retention_days: 90 }]);
  });

  it("standard oppbevaring er 365 dager når variabelen er tom eller usatt", async () => {
    const runtime = await startOutcomeLedger({ pool: NO_POOL, processKind: "api", env: { [OUTCOME_LEDGER_FLAG]: "on" }, reader: fakeReader(), recorder: NO_RECORDER, log: () => undefined });
    expect(runtime.retention_days).toBe(365);
  });

  it("mangler migrasjonen (leseren kaster) nektes oppstarten: feilen går videre, og `outcomeLedgerOrExit` logger KUN SQLSTATE-koden (aldri feilteksten)", async () => {
    const dbError = Object.assign(new Error('relation "x" does not exist; host=10.0.0.5 password=hunter2'), { code: "42P01" });
    const reader = fakeReader({ business: dbError });
    await expect(startOutcomeLedger({ pool: NO_POOL, processKind: "api", env: { [OUTCOME_LEDGER_FLAG]: "on" }, reader, recorder: NO_RECORDER, log: () => undefined })).rejects.toBe(dbError);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${String(code)}`); }) as never);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line?: unknown) => { errors.push(String(line)); });
    await expect(outcomeLedgerOrExit(NO_POOL, "api", { [OUTCOME_LEDGER_FLAG]: "on" }, { reader, recorder: NO_RECORDER, log: () => undefined })).rejects.toThrow("exit:1");
    const line = JSON.parse(errors[0] as string) as { msg: string; code: string };
    expect(line.msg).toBe("ev11_outcomes_startup_failed_refusing_to_start");
    expect(line.code).toBe("pg_42P01");
    expect(errors[0]).not.toContain("hunter2");
    expect(errors[0]).not.toContain("10.0.0.5");
  });
});

describe("seksjonen EV-11: tellinger per rom, aldri summert, aldri radinnhold", () => {
  it("gjør NØYAKTIG ett `counts()`-kall per lærbare rom (rekkefølgen i kontrakten, kun tenant og rom i omfanget), og aldri `health`/`guest` eller en annen lesemetode", async () => {
    const reader = fakeReader();
    await outcomeLedgerSection(reader, 365)(ctx("tenant-a"));
    expect(reader.scopes).toEqual(OUTCOME_LEARNABLE_SPACES.map((memory_space_id) => ({ tenant_id: "tenant-a", memory_space_id })));
    expect(reader.scopes.map((s) => Object.keys(s).sort())).toEqual(OUTCOME_LEARNABLE_SPACES.map(() => ["memory_space_id", "tenant_id"]));
    expect(reader.scopes.map((s) => s.memory_space_id)).not.toContain("health" as never);
    expect(reader.scopes.map((s) => s.memory_space_id)).not.toContain("guest" as never);
  });

  it("tallene står per rom, og ingen linje eller sammendrag har en sum på tvers av rom", async () => {
    const reader = fakeReader({
      business: emptyCounts({ experiments_by_status: { registered: 0, running: 1, closed: 2, aborted: 0 }, decisions: 3, observations: 5, last_registered_at: "2026-12-15T05:00:00.000Z" }),
      project: emptyCounts({ experiments_by_status: { registered: 0, running: 0, closed: 4, aborted: 0 }, decisions: 6, actions: 1, observations: 8 })
    });
    const section = await outcomeLedgerSection(reader, 365)(ctx());
    expect(section.ev).toBe("EV-11");
    expect(section.title_no).toBe("Utfallslager");
    expect(section.mode).toBe("observe");
    expect(section.status).toBe("OK");
    const business = section.findings.find((l) => l.startsWith("Rom business:")) as string;
    const project = section.findings.find((l) => l.startsWith("Rom project:")) as string;
    expect(business).toContain("3 eksperimenter (registrert 0, pågår 1, avsluttet 2, avbrutt 0), 3 beslutninger, 0 handlinger, 5 observasjoner; siste registrering 2026-12-15T05:00:00.000Z");
    expect(project).toContain("4 eksperimenter (registrert 0, pågår 0, avsluttet 4, avbrutt 0), 6 beslutninger, 1 handlinger, 8 observasjoner; ingen registrering ennå");
    // rom uten rader står som EN eksplisitt linje (aldri en stille utelatelse), og rommene med rader kommer først
    expect(section.findings.some((l) => /^Rom (personal|home|shared):/.test(l))).toBe(false);
    expect(section.findings).toContain("Rom uten rader: personal, home, shared.");
    expect(section.findings.slice(0, 2).map((l) => l.slice(0, 13))).toEqual(["Rom business:", "Rom project: "]);
    // summene på tvers (3+4=7 eksperimenter, 3+6=9 beslutninger, 5+8=13 observasjoner) finnes ingen steder
    const everything = [section.summary_no, ...section.findings].join("\n");
    for (const sum of ["7 eksperimenter", "9 beslutninger", "13 observasjoner", "1 handlinger i alt", "i alt", "totalt", "sammenlagt"]) expect(everything, sum).not.toContain(sum);
    expect(section.summary_no).toContain("aldri summert på tvers");
  });

  it("et tomt lager sier det eksplisitt (ingen rader i noe lærbart rom ennå), og tallene kommer før de faste notatene (den gjengitte rapporten viser bare de første fire linjene)", async () => {
    const empty = await outcomeLedgerSection(fakeReader(), 365)(ctx());
    expect(empty.status).toBe("OK");
    expect(empty.findings[0]).toBe("Ingen rader ennå i noe lærbart rom (personal, business, project, home, shared).");
    expect(empty.findings.filter((l) => l.startsWith("Rom "))).toEqual([]);
    const reader = fakeReader({ business: emptyCounts({ experiments_by_status: { registered: 0, running: 0, closed: 1, aborted: 0 }, decisions: 1, observations: 1, claims_by_domain_method: [{ domain: "ads", method: "ab_test", claims: claims({ improved: 1 }) }] }) });
    const filled = await outcomeLedgerSection(reader, 365)(ctx());
    expect(filled.findings.slice(0, 3)).toEqual([
      "Rom business: 1 eksperimenter (registrert 0, pågår 0, avsluttet 1, avbrutt 0), 1 beslutninger, 0 handlinger, 1 observasjoner; ingen registrering ennå.",
      "Rom business, ads/ab_test: forbedret 1, forverret 0, ingen påvist endring 0, observert etter 0, utilstrekkelig evidens 0.",
      "Rom uten rader: personal, project, home, shared."
    ]);
    expect(filled.findings[3]).toContain("Tallene gjelder rapportens egen tenant");
  });

  it("påstander står med norske ord per (rom, domene/metode); utilstrekkelig evidens er ikke «ingen effekt»", async () => {
    const reader = fakeReader({
      business: emptyCounts({ claims_by_domain_method: [{ domain: "ads", method: "ab_test", claims: claims({ improved: 2, worsened: 1, no_detectable_change: 3, observed_after: 4, insufficient_evidence: 5 }) }] })
    });
    const section = await outcomeLedgerSection(reader, 365)(ctx());
    expect(section.findings).toContain("Rom business, ads/ab_test: forbedret 2, forverret 1, ingen påvist endring 3, observert etter 4, utilstrekkelig evidens 5.");
    expect(section.findings.filter((l) => l.includes("ads/ab_test"))).toHaveLength(1);
  });

  it("faste linjer: oppbevaring, tverr-rom deny-all, health/guest aldri lærbare, og at læring IKKE er aktivert (lageret er evidens, aldri en tillatelse)", async () => {
    const section = await outcomeLedgerSection(fakeReader(), 90)(ctx());
    const text = section.findings.join("\n");
    expect(text).toContain("Oppbevaring: 90 dager (JARVIS_EV_OUTCOME_RETENTION_DAYS)");
    expect(text).toContain("Tverr-rom: nektet for alle (deny-all); health og guest er aldri lærbare.");
    expect(text).toContain("Læring er IKKE aktivert");
    expect(text).toContain("aldri en tillatelse");
    expect(section.observed_at).toBe("2026-12-16T10:00:00.000Z");
    expect(section.source).toContain("aldri radinnhold");
  });

  it("avkortet påstandstelling i et rom gir ATTENTION og navngir rommet (aldri OK)", async () => {
    const section = await outcomeLedgerSection(fakeReader({ project: emptyCounts({ truncated: true }) }), 365)(ctx());
    expect(section.status).toBe("ATTENTION");
    expect(section.summary_no).toContain("project");
    expect(section.findings.find((l) => l.startsWith("Rom project:"))).toContain("avkortet til de nyeste observasjonene");
    expect(section.findings.filter((l) => l.includes("avkortet"))).toHaveLength(1);
    expect(section.findings.find((l) => l.startsWith("Rom uten rader:"))).toBe("Rom uten rader: personal, business, home, shared.");
  });

  it("en feil fra lageret KASTES (rapporten gjør den til UNKNOWN): aldri en fabrikkert null, og ingen delvis seksjon", async () => {
    const boom = Object.assign(new Error("connection refused host=10.0.0.5"), { code: "ECONNREFUSED" });
    await expect(outcomeLedgerSection(fakeReader({ home: boom }), 365)(ctx())).rejects.toBe(boom);
  });

  it("en ugyldig tenant-id (utenfor id-alfabetet) gir en feil, ikke en seksjon", async () => {
    const reader = new PgOutcomeLedgerReader(NO_POOL);
    const error = await outcomeLedgerSection(reader, 365)(ctx("med mellomrom og ; semikolon")).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("pool_touched"); // avvist av kontrakten FØR databasen røres
  });

  it(`påstandslinjene er begrenset til ${MAX_CLAIM_LINES}; resten telles i én sluttlinje (en lang rapport går til modellen)`, async () => {
    const group = (domain: "ads" | "sales" | "coding" | "models" | "voice" | "personal", method: "ab_test" | "holdout" | "control_period" | "none") => ({ domain, method, claims: claims({ improved: 1 }) });
    const many = (["ads", "sales", "coding", "models", "voice", "personal"] as const).flatMap((d) => (["ab_test", "holdout", "control_period", "none"] as const).map((m) => group(d, m)));
    expect(many).toHaveLength(24);
    const reader = fakeReader({ personal: emptyCounts({ claims_by_domain_method: many }), business: emptyCounts({ claims_by_domain_method: many.slice(0, 6) }) });
    const section = await outcomeLedgerSection(reader, 365)(ctx());
    expect(section.findings.filter((l) => /^Rom \w+, \w+\/\w+:/.test(l))).toHaveLength(MAX_CLAIM_LINES);
    expect(section.findings).toContain("... og 6 flere påstandsgrupper (ikke vist).");
  });
});
