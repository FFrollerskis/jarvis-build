import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ExpertRegistryUsageError, MAX_APPROVAL_BYTES, MAX_DRAFT_BYTES, MAX_QUARANTINE_BYTES, MAX_QUARANTINE_SOURCES, MAX_ROUTE_VALUES, MAX_SUBMISSION_BYTES, describeExport, describePlan, describePublication, describeUnexpectedError, guardedIo, jsonTerminalSafe, parseExpertRegistryArgs, runExpertRegistryCli,
  type ExpertRegistryContext, type ExpertRegistryIo, type ExpertRegistryPorts
} from "../src/expert-registry-cli.ts";
import { FileLimitError, NotUtf8Error, openNewFile, readRegularFile, readStreamCapped } from "../src/expert-registry-io.ts";
import { terminalSafe } from "../src/device-trust-cli.ts";

/**
 * WP-EX0b: eier-CLI-en for ekspertregisteret UTEN database: bruksfeil, flagg-matrisen, nekt-uten-databasetilgang, utskriftssikkerhet og filgrensene. En «giftpool» teller hver berøring: alt som skal skje FØR databasen (bruksfeil, ugyldig flagg, flagget AV,
 * feil bekreftelse, uleselig eller ugyldig input) beviser at poolen aldri ble rørt. Selve flyten mot ekte Postgres står i `wpex0b-expert-registry-flow.test.ts`.
 */
const NUL = String.fromCharCode(0);
const ESC = String.fromCharCode(0x1b);
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const VERSION = `exv1_${"a".repeat(64)}`;
const T = "tenant-eksempel";

function poisonPool(): { pool: pg.Pool; touches: () => number } {
  let touches = 0;
  const pool = new Proxy({}, { get: () => { touches += 1; throw new Error("db_touched"); } }) as unknown as pg.Pool;
  return { pool, touches: () => touches };
}

/** Portene (konstitusjon, modellkatalog, autoritet) skal aldri røres i disse testene: en berøring feiler. */
const poisonPorts = (): ExpertRegistryPorts => {
  const touched = (): never => {
    throw new Error("port_touched");
  };
  return { constitution: { verify: async () => touched() }, models: { isRegistered: () => touched() }, authority: { authorize: async () => touched() }, signingRequest: async () => touched(), verification: () => touched() };
};

interface Harness {
  ctx: ExpertRegistryContext;
  out: string[];
  err: string[];
  raw: string[];
  calls: { readFile: string[]; readStdin: number; openNewFile: string[] };
  /** Taket (maxBytes) CLI-en ga hver lesing, i rekkefølge: harnessen håndhever det ikke selv, men en test kan fastslå verdien ved kallestedet. */
  caps: { readFile: number[]; readStdin: number[] };
  touches: () => number;
}

function harness(over: { env?: Record<string, string | undefined>; stdin?: string | (() => never); files?: Record<string, string>; readError?: (path: string) => unknown } = {}): Harness {
  const poison = poisonPool();
  const out: string[] = [];
  const err: string[] = [];
  const raw: string[] = [];
  const calls = { readFile: [] as string[], readStdin: 0, openNewFile: [] as string[] };
  const caps = { readFile: [] as number[], readStdin: [] as number[] };
  const ctx: ExpertRegistryContext = {
    owner: { owner_person_id: "person-owner" },
    pool: poison.pool,
    env: over.env ?? { JARVIS_EXPERTISE: "true" },
    clock: { now: () => new Date("2026-11-26T12:00:00.000Z") },
    ports: poisonPorts(),
    io: { out: (l) => out.push(l), err: (l) => err.push(l), raw: (t) => raw.push(t) },
    readFile: (path, maxBytes) => {
      calls.readFile.push(path);
      caps.readFile.push(maxBytes);
      const failure = over.readError?.(path);
      if (failure !== undefined) throw failure;
      const text = over.files?.[path];
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    readStdin: async (maxBytes) => {
      calls.readStdin += 1;
      caps.readStdin.push(maxBytes);
      if (typeof over.stdin === "function") over.stdin();
      if (over.stdin === undefined) throw new Error("no_stdin");
      return over.stdin as string;
    },
    openNewFile: (path) => {
      calls.openNewFile.push(path);
      return { write: () => undefined, abort: () => undefined };
    }
  };
  return { ctx, out, err, raw, calls, caps, touches: poison.touches };
}

const run = async (argv: string[], h: Harness): Promise<number> => runExpertRegistryCli(argv, h.ctx);
const parseError = (argv: string[]): string => {
  try {
    parseExpertRegistryArgs(argv);
  } catch (error) {
    if (error instanceof ExpertRegistryUsageError) return error.message;
    throw error;
  }
  return "";
};

describe("A: argumentene (lukket, streng, ingen skjønn)", () => {
  it("gyldige former gir en typet struktur", () => {
    expect(parseExpertRegistryArgs(["status", "--tenant", T])).toMatchObject({ command: "status", tenant: T, version: null, confirm: null });
    expect(parseExpertRegistryArgs(["list", "--tenant", T])).toMatchObject({ command: "list" });
    expect(parseExpertRegistryArgs(["show", "--tenant", T, "--version", VERSION])).toMatchObject({ command: "show", version: VERSION });
    expect(parseExpertRegistryArgs(["verify", "--tenant", T])).toMatchObject({ command: "verify", expert: null });
    expect(parseExpertRegistryArgs(["verify", "--tenant", T, "--expert", "saas-pricing"])).toMatchObject({ expert: "saas-pricing" });
    expect(parseExpertRegistryArgs(["import", "--tenant", T, "--stdin"])).toMatchObject({ command: "import", stdin: true, file: null, quarantine: [], confirm: null });
    expect(parseExpertRegistryArgs(["import", "--tenant", T, "--file", "/data/utkast.json", "--confirm", T])).toMatchObject({ file: "/data/utkast.json", stdin: false, confirm: T });
    expect(parseExpertRegistryArgs(["import", "--tenant", T, "--stdin", "--quarantine", "src-a=/q/a.txt", "--quarantine", "src-b=/q/b=c.txt"]).quarantine).toEqual([
      { source_id: "src-a", path: "/q/a.txt" },
      { source_id: "src-b", path: "/q/b=c.txt" }
    ]);
    expect(parseExpertRegistryArgs(["export", "--tenant", T, "--version", VERSION, "--out", "/data/p.json", "--audience", "company"])).toMatchObject({ command: "export", out: "/data/p.json", stdout: false, audience: "company" });
    expect(parseExpertRegistryArgs(["export", "--tenant", T, "--version", VERSION, "--stdout", "--confirm", T])).toMatchObject({ stdout: true, out: null, audience: null, confirm: T });
  });

  const bad: Array<[string, string[], RegExp]> = [
    ["ingen kommando", [], /kommando mangler/],
    ["ukjent kommando", ["slett"], /ukjent kommando/],
    ["prototypenavn er ikke kommandoer", ["constructor", "--tenant", T], /ukjent kommando/],
    ["__proto__ er ikke en kommando", ["__proto__"], /ukjent kommando/],
    ["toString er ikke en kommando", ["toString"], /ukjent kommando/],
    ["publish uten versjon", ["publish", "--tenant", T, "--approval-stdin"], /--version er påkrevd/],
    ["publish uten godkjenning", ["publish", "--tenant", T, "--version", VERSION], /NØYAKTIG én av --approval-file/],
    ["publish med to godkjenningskilder", ["publish", "--tenant", T, "--version", VERSION, "--approval-file", "/a", "--approval-stdin"], /NØYAKTIG én av --approval-file/],
    ["publish med tom godkjenningssti", ["publish", "--tenant", T, "--version", VERSION, "--approval-file", ""], /sti på/],
    ["request-publish uten mål", ["request-publish", "--tenant", T, "--version", VERSION], /NØYAKTIG én av --out/],
    ["request-publish med --confirm (skriver ingenting)", ["request-publish", "--tenant", T, "--version", VERSION, "--stdout", "--confirm", T], /ukjent flagg/],
    ["eval-register uten kilde", ["eval-register", "--tenant", T, "--version", VERSION], /NØYAKTIG én av --file/],
    ["eval-register med --quarantine", ["eval-register", "--tenant", T, "--version", VERSION, "--stdin", "--quarantine", "a=b"], /ukjent flagg/],
    ["record-check uten utfall", ["record-check", "--tenant", T, "--version", VERSION], /--outcome er påkrevd/],
    ["record-check med ukjent utfall", ["record-check", "--tenant", T, "--version", VERSION, "--outcome", "ok"], /--outcome må være en av verified, failed, source_changed/],
    ["record-check med utfall i store bokstaver", ["record-check", "--tenant", T, "--version", VERSION, "--outcome", "VERIFIED"], /--outcome må være/],
    ["recall uten årsak", ["recall", "--tenant", T, "--version", VERSION], /--reason er påkrevd/],
    ["recall med ukjent årsak", ["recall", "--tenant", T, "--version", VERSION, "--reason", "fordi"], /--reason må være en av/],
    ["route uten risikoklasse", ["route", "--tenant", T, "--domain", "tax"], /--risk-class er påkrevd/],
    ["route med ukjent risikoklasse", ["route", "--tenant", T, "--risk-class", "critical"], /--risk-class må være en av low, medium, high/],
    ["route med ukjent output-scope", ["route", "--tenant", T, "--risk-class", "low", "--output-scope", "alle"], /--output-scope må være/],
    ["route med ugyldig person-id", ["route", "--tenant", T, "--risk-class", "low", "--person", "a b"], /--person må være/],
    ["route med domene som er en sti", ["route", "--tenant", T, "--risk-class", "low", "--domain", "../x"], /--domain må være/],
    ["route med jurisdiksjon med nulltegn", ["route", "--tenant", T, "--risk-class", "low", "--jurisdiction", `NO${NUL}`], /--jurisdiction må være/],
    ["route med for mange domener", ["route", "--tenant", T, "--risk-class", "low", ...Array.from({ length: MAX_ROUTE_VALUES + 1 }, (_, i) => ["--domain", `d${i}`]).flat()], /høyst 20 --domain/],
    ["route med --confirm", ["route", "--tenant", T, "--risk-class", "low", "--confirm", T], /ukjent flagg/],
    ["--domain hører ikke til recall", ["recall", "--tenant", T, "--version", VERSION, "--reason", "factual_defect", "--domain", "tax"], /ukjent flagg/],
    ["stor bokstav i kommandoen", ["STATUS", "--tenant", T], /ukjent kommando/],
    ["--tenant mangler", ["status"], /--tenant er påkrevd/],
    ["--tenant uten verdi", ["status", "--tenant"], /mangler verdi/],
    ["--tenant etterfulgt av et flagg", ["status", "--tenant", "--version"], /mangler verdi/],
    ["--tenant to ganger", ["status", "--tenant", T, "--tenant", "tenant-annen"], /flere ganger/],
    ["tenant med stor bokstav", ["status", "--tenant", "Tenant-A"], /--tenant må være/],
    ["tenant med mellomrom", ["status", "--tenant", "a b"], /--tenant må være/],
    ["tenant for kort", ["status", "--tenant", "a"], /--tenant må være/],
    ["tenant med sti", ["status", "--tenant", "../x"], /--tenant må være/],
    ["likhetstegn-form", ["status", `--tenant=${T}`], /ukjent flagg/],
    ["uten --foran", ["status", "tenant"], /uventet argument/],
    ["flagg fra en annen kommando (status --version)", ["status", "--tenant", T, "--version", VERSION], /ukjent flagg/],
    ["flagg fra en annen kommando (list --confirm)", ["list", "--tenant", T, "--confirm", T], /ukjent flagg/],
    ["flagg fra en annen kommando (show --expert)", ["show", "--tenant", T, "--version", VERSION, "--expert", "x"], /ukjent flagg/],
    ["flagg fra en annen kommando (verify --version)", ["verify", "--tenant", T, "--version", VERSION], /ukjent flagg/],
    ["--stdout hører ikke til import", ["import", "--tenant", T, "--stdout"], /ukjent flagg/],
    ["--stdin hører ikke til export", ["export", "--tenant", T, "--version", VERSION, "--stdin"], /ukjent flagg/],
    ["--quarantine hører ikke til export", ["export", "--tenant", T, "--version", VERSION, "--stdout", "--quarantine", "a=b"], /ukjent flagg/],
    ["--version mangler for show", ["show", "--tenant", T], /--version er påkrevd/],
    ["--version mangler for export", ["export", "--tenant", T, "--stdout"], /--version er påkrevd/],
    ["versjon med 63 heksadesimale tegn", ["show", "--tenant", T, "--version", `exv1_${"a".repeat(63)}`], /--version må være/],
    ["versjon med store heksadesimale tegn", ["show", "--tenant", T, "--version", `exv1_${"A".repeat(64)}`], /--version må være/],
    ["versjon med annet prefiks", ["show", "--tenant", T, "--version", `exv2_${"a".repeat(64)}`], /--version må være/],
    ["ekspert-id med stor bokstav", ["verify", "--tenant", T, "--expert", "Saas"], /--expert må være/],
    ["import uten kilde", ["import", "--tenant", T], /NØYAKTIG én av --file/],
    ["import med både --file og --stdin", ["import", "--tenant", T, "--file", "/x", "--stdin"], /NØYAKTIG én av --file/],
    ["--stdin to ganger", ["import", "--tenant", T, "--stdin", "--stdin"], /flere ganger/],
    ["--file to ganger", ["import", "--tenant", T, "--file", "/a", "--file", "/b"], /flere ganger/],
    ["export uten mål", ["export", "--tenant", T, "--version", VERSION], /NØYAKTIG én av --out/],
    ["export med både --out og --stdout", ["export", "--tenant", T, "--version", VERSION, "--out", "/x", "--stdout"], /NØYAKTIG én av --out/],
    ["--stdout to ganger", ["export", "--tenant", T, "--version", VERSION, "--stdout", "--stdout"], /flere ganger/],
    ["ukjent målgruppe", ["export", "--tenant", T, "--version", VERSION, "--stdout", "--audience", "alle"], /--audience må være/],
    ["målgruppe med stor bokstav", ["export", "--tenant", T, "--version", VERSION, "--stdout", "--audience", "Global"], /--audience må være/],
    ["feil bekreftelse", ["import", "--tenant", T, "--stdin", "--confirm", "tenant-annen"], /NØYAKTIG tenant-id-en/],
    ["bekreftelse med annen skrivemåte", ["export", "--tenant", T, "--version", VERSION, "--stdout", "--confirm", `${T} `], /NØYAKTIG tenant-id-en/],
    ["tom bekreftelse (verdi som er et flagg)", ["import", "--tenant", T, "--stdin", "--confirm", "--stdin"], /mangler verdi/],
    ["karantene uten likhetstegn", ["import", "--tenant", T, "--stdin", "--quarantine", "src-a"], /--quarantine må være/],
    ["karantene uten id", ["import", "--tenant", T, "--stdin", "--quarantine", "=/q"], /--quarantine må være/],
    ["karantene uten sti", ["import", "--tenant", T, "--stdin", "--quarantine", "src-a="], /--quarantine må være/],
    ["karantene med ugyldig id", ["import", "--tenant", T, "--stdin", "--quarantine", "a b=/q"], /kilde-id må være/],
    ["karantene med samme id to ganger", ["import", "--tenant", T, "--stdin", "--quarantine", "a=/q1", "--quarantine", "a=/q2"], /samme kilde-id/],
    ["for mange karantenekilder", ["import", "--tenant", T, "--stdin", ...Array.from({ length: MAX_QUARANTINE_SOURCES + 1 }, (_, i) => ["--quarantine", `s${i}=/q/${i}`]).flat()], /høyst/],
    ["sti med nulltegn", ["import", "--tenant", T, "--file", `/a${NUL}b`], /sti på/],
    ["tom sti", ["export", "--tenant", T, "--version", VERSION, "--out", ""], /sti på/],
    ["for lang sti", ["import", "--tenant", T, "--file", `/${"a".repeat(5000)}`], /sti på/]
  ];
  for (const [label, argv, pattern] of bad) {
    it(`avvises: ${label}`, () => {
      expect(parseError(argv)).toMatch(pattern);
    });
  }

  it("feilmeldingen gjentar aldri mer enn 40 tegn av et ukjent flagg eller en ukjent kommando", () => {
    const long = "x".repeat(300);
    expect(parseError(["status", "--tenant", T, `--${long}`]).length).toBeLessThan(200);
    expect(parseError([long]).length).toBeLessThan(200);
    expect(parseError(["status", long]).length).toBeLessThan(200);
  });
});

/** De skrivende kommandoene i del b (dry-run og bekreftet) som flagget slår av, for flagg-matrisen. */
const GATED_CASES: string[][] = [
  ["eval-register", "--tenant", T, "--version", VERSION, "--stdin"],
  ["eval-register", "--tenant", T, "--version", VERSION, "--stdin", "--confirm", T],
  ["request-publish", "--tenant", T, "--version", VERSION, "--stdout"],
  ["request-publish", "--tenant", T, "--version", VERSION, "--out", "/data/req.json"],
  ["publish", "--tenant", T, "--version", VERSION, "--approval-stdin"],
  ["publish", "--tenant", T, "--version", VERSION, "--approval-file", "/data/a.json", "--confirm", T],
  ["record-check", "--tenant", T, "--version", VERSION, "--outcome", "verified"],
  ["record-check", "--tenant", T, "--version", VERSION, "--outcome", "failed", "--confirm", T]
];
/** `recall` virker uansett flagget (ren innstramming); et ugyldig flagg stopper den likevel. */
const RECALL_CASES: string[][] = [
  ["recall", "--tenant", T, "--version", VERSION, "--reason", "factual_defect"],
  ["recall", "--tenant", T, "--version", VERSION, "--reason", "factual_defect", "--confirm", T]
];
const WRITING_CASES: string[][] = [...GATED_CASES, ...RECALL_CASES];

describe("utskriften av en publisering (det eieren leser før signering)", () => {
  const plan = {
    expert_id: "eksempel-ekspert", version_id: VERSION, target_scope: "company", domain: "tax", risk_class: "low", family: "tax" as const, professional_family: true, newer_recalled: [] as string[], newer_published: null as string | null,
    dossier_digest: "d".repeat(64), constitution_version: 2, constitution_digest: "c".repeat(64)
  };
  const warnings = (over: Partial<Parameters<typeof describePublication>[0]>): string[] => describePublication({ ...plan, ...over }).filter((line) => line.includes("ADVARSEL"));

  it("domenefamilie og risikoklasse står tydelig, med at klassen er forfatter-erklært; jus, skatt og medisin under `high` varsles", () => {
    expect(describePublication(plan)).toContain("  DOMENEFAMILIE: tax   RISIKOKLASSE: low (erklært av pakkens forfatter; registeret vurderer den ikke)");
    expect(describePublication({ ...plan, family: null, professional_family: false })).toContain("  DOMENEFAMILIE: uklassifisert   RISIKOKLASSE: low (erklært av pakkens forfatter; registeret vurderer den ikke)");
    for (const risk_class of ["low", "medium"]) expect(warnings({ risk_class })).toEqual([expect.stringContaining("fagpersonkravet gjelder kun risikoklasse high")]);
    expect(warnings({ risk_class: "high" })).toEqual([]);
    expect(warnings({ family: "business", professional_family: false })).toEqual([]);
  });

  it("en ELDRE versjon enn en tilbakekalt varsles med versjonene (høyst tre, resten telles)", () => {
    const newer = [1, 2, 3, 4, 5].map((n) => `exv1_${String(n).repeat(64)}`);
    const [line] = warnings({ newer_recalled: newer.slice(0, 1), risk_class: "high" });
    expect(line).toContain(`(${newer[0]})`);
    expect(line).toContain("det den ELDRE versjonen ruteren bruker");
    const [many] = warnings({ newer_recalled: newer, risk_class: "high" });
    expect(many).toContain(`(${newer.slice(0, 3).join(", ")} og 2 til)`);
    expect(many).not.toContain(newer[3]);
  });

  it("en ELDRE versjon enn den publiserte varsles med den publiserte versjonen", () => {
    const current = `exv1_${"a".repeat(64)}`;
    expect(warnings({ newer_published: current, risk_class: "high" })).toEqual([`  ADVARSEL: denne versjonen er ELDRE enn den publiserte versjonen av samme ekspert (${current}). Publiseres den, bytter ruteren til den ELDRE versjonen.`]);
    expect(warnings({ risk_class: "high" })).toEqual([]);
  });
});

describe("B: bruksfeil, flagg og input avgjøres FØR databasen (giftpoolen berøres aldri)", () => {
  it("bruksfeil gir exit 2 med bruksteksten, uavhengig av flagget, uten å lese input eller røre databasen", async () => {
    for (const env of [{}, { JARVIS_EXPERTISE: "true" }, { JARVIS_EXPERTISE: "false" }, { JARVIS_EXPERTISE: "TRUE" }]) {
      const h = harness({ env, stdin: "{}" });
      expect(await run(["import", "--tenant", T], h)).toBe(2);
      expect(h.err.join("\n")).toContain("bruk: expert-registry-main.ts");
      expect(h.touches()).toBe(0);
      expect(h.calls.readStdin + h.calls.readFile.length + h.calls.openNewFile.length).toBe(0);
    }
  });

  it("flagget: usatt, tom og «false» er AV; nøyaktig «true» er PÅ; alt annet er ugyldig (exit 2, aldri en stille av eller på)", async () => {
    const off: Array<string | undefined> = [undefined, "", "false"];
    const invalid = ["TRUE", "True", "1", "0", "yes", "no", "on", "off", "enabled", "tru", "true ", " true", " ", "false ", "FALSE", "null", "undefined"];
    for (const value of off) {
      const h = harness({ env: value === undefined ? {} : { JARVIS_EXPERTISE: value }, stdin: "{}" });
      expect(await run(["import", "--tenant", T, "--stdin"], h), JSON.stringify(value)).toBe(3);
      expect(h.err.join("\n")).toContain("avvist: expertise_disabled");
      expect(h.touches()).toBe(0);
    }
    for (const value of invalid) {
      for (const argv of [["status", "--tenant", T], ["list", "--tenant", T], ["verify", "--tenant", T], ["import", "--tenant", T, "--stdin"], ["export", "--tenant", T, "--version", VERSION, "--stdout"], ...WRITING_CASES, ["route", "--tenant", T, "--risk-class", "low"]]) {
        const h = harness({ env: { JARVIS_EXPERTISE: value }, stdin: "{}" });
        expect(await run(argv, h), `${JSON.stringify(value)} ${argv[0]}`).toBe(2);
        expect(h.err.join("\n")).toContain("JARVIS_EXPERTISE har en ugyldig verdi");
        expect(h.touches()).toBe(0);
        expect(h.out).toEqual([]);
        expect(h.calls.readStdin + h.calls.readFile.length + h.calls.openNewFile.length).toBe(0);
      }
    }
    // verdien gjengis aldri (den kan være hva som helst, også noe som ligner en hemmelighet)
    const sentinel = "ENABLED-SENTINEL-x7q";
    const echoed = harness({ env: { JARVIS_EXPERTISE: sentinel } });
    expect(await run(["status", "--tenant", T], echoed)).toBe(2);
    expect(echoed.err.join("\n")).not.toContain(sentinel);
    // PÅ: kommandoen går videre til å lese input (og feiler her på ugyldig JSON uten databasetilgang)
    const on = harness({ env: { JARVIS_EXPERTISE: "true" }, stdin: "ikke json" });
    expect(await run(["import", "--tenant", T, "--stdin"], on)).toBe(2);
    expect(on.calls.readStdin).toBe(1);
    expect(on.touches()).toBe(0);
  });

  it("flagget AV: alle skrivende kommandoer nektes HELT (også som dry-run) med expertise_disabled, uten å lese input, åpne en fil eller røre databasen eller portene", async () => {
    const cases: string[][] = [
      ["import", "--tenant", T, "--stdin"],
      ["import", "--tenant", T, "--stdin", "--confirm", T],
      ["import", "--tenant", T, "--file", "/data/utkast.json", "--confirm", T],
      ["export", "--tenant", T, "--version", VERSION, "--stdout"],
      ["export", "--tenant", T, "--version", VERSION, "--stdout", "--confirm", T],
      ["export", "--tenant", T, "--version", VERSION, "--out", "/data/p.json", "--confirm", T],
      ...GATED_CASES
    ];
    for (const env of [{}, { JARVIS_EXPERTISE: "" }, { JARVIS_EXPERTISE: "false" }]) {
      for (const argv of cases) {
        const h = harness({ env, stdin: "{}", files: { "/data/utkast.json": "{}" } });
        expect(await run(argv, h), argv.join(" ")).toBe(3);
        expect(h.err.join("\n")).toContain("avvist: expertise_disabled");
        expect(h.out).toEqual([]);
        expect(h.raw).toEqual([]);
        expect(h.touches()).toBe(0);
        expect(h.calls.readStdin + h.calls.readFile.length + h.calls.openNewFile.length).toBe(0);
      }
    }
  });

  it("flagget AV: `recall` nektes IKKE av flagget (den går videre til databasen, som her er giftig)", async () => {
    for (const env of [{}, { JARVIS_EXPERTISE: "" }, { JARVIS_EXPERTISE: "false" }]) {
      for (const argv of RECALL_CASES) {
        const h = harness({ env });
        expect(await run(argv, h), argv.join(" ")).toBe(3);
        expect(h.err.join("\n")).not.toContain("expertise_disabled");
        expect(h.touches()).toBeGreaterThan(0);
      }
    }
  });

  it("feil bekreftelse (exit 2) er en bruksfeil som avgjøres før noe leses eller skrives, også med flagget PÅ", async () => {
    const h = harness({ stdin: "{}" });
    expect(await run(["import", "--tenant", T, "--stdin", "--confirm", "tenant-annen"], h)).toBe(2);
    expect(h.calls.readStdin).toBe(0);
    expect(h.touches()).toBe(0);
  });

  it("import: en fil som ikke kan leses, ugyldig JSON, for stor input og en uleselig karantenekilde gir exit 2 uten databasetilgang, og utkastets tekst gjengis aldri", async () => {
    const SECRETISH = "SYNTETISK-UTKASTTEKST-SOM-IKKE-SKAL-SKRIVES";
    let h = harness({ files: {} });
    expect(await run(["import", "--tenant", T, "--file", "/mangler.json"], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese utkastet");
    expect(h.touches()).toBe(0);

    h = harness({ stdin: `{"a": ${SECRETISH} ,}` });
    expect(await run(["import", "--tenant", T, "--stdin"], h)).toBe(2);
    expect(h.err.join("\n")).toContain("ikke gyldig JSON");
    expect(h.err.join("\n")).not.toContain(SECRETISH);
    expect(h.touches()).toBe(0);

    h = harness({ stdin: () => { throw new FileLimitError("stream_too_large"); } });
    expect(await run(["import", "--tenant", T, "--stdin"], h)).toBe(2);
    expect(h.err.join("\n")).toContain(`høyst ${MAX_DRAFT_BYTES} byte`);
    expect(h.touches()).toBe(0);

    h = harness({ files: { "/d.json": "{}" } });
    expect(await run(["import", "--tenant", T, "--file", "/d.json", "--quarantine", "src-a=/q/mangler.txt"], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese karantenekilden src-a");
    expect(h.touches()).toBe(0);
  });

  it("import: taket CLI-en gir lesingen er EKSAKT 4 194 304 byte, for utkastet (fil og stdin) og for hver karantenekilde: taket er festet ved kallestedet, ikke bare i lesefunksjonene", async () => {
    // tallene står som bokstaver: feilmeldingen interpolerer samme konstant, så en test mot konstanten alene ville fulgt en endret verdi
    expect(MAX_DRAFT_BYTES).toBe(4_194_304);
    expect(MAX_QUARANTINE_BYTES).toBe(4_194_304);
    let h = harness({ stdin: "ikke json" });
    expect(await run(["import", "--tenant", T, "--stdin"], h)).toBe(2);
    expect(h.caps).toEqual({ readFile: [], readStdin: [4_194_304] });
    h = harness({ files: { "/d.json": "ikke json" } });
    expect(await run(["import", "--tenant", T, "--file", "/d.json"], h)).toBe(2);
    expect(h.caps).toEqual({ readFile: [4_194_304], readStdin: [] });
    // utkastet først, så hver karantenekilde i rekkefølge; den siste mangler og stopper løpet før databasen
    h = harness({ files: { "/d.json": "{}", "/q/a.txt": "tekst a" } });
    expect(await run(["import", "--tenant", T, "--file", "/d.json", "--quarantine", "src-a=/q/a.txt", "--quarantine", "src-b=/q/mangler.txt"], h)).toBe(2);
    expect(h.calls.readFile).toEqual(["/d.json", "/q/a.txt", "/q/mangler.txt"]);
    expect(h.caps.readFile).toEqual([4_194_304, 4_194_304, 4_194_304]);
    expect(h.touches()).toBe(0);
  });

  it("import: bytene er ikke gyldig UTF-8 (fil, stdin og karantenekilde) gir en lukket avvisning med exit 2 uten databasetilgang, og aldri en lesing med erstatningstegn", async () => {
    let h = harness({ readError: (path) => (path === "/d.json" ? new NotUtf8Error("not_utf8") : undefined) });
    expect(await run(["import", "--tenant", T, "--file", "/d.json"], h)).toBe(2);
    expect(h.err[0]).toBe("avvist: invalid_input:pack_not_utf8");
    expect(h.err[1]).toContain("UTF-8");
    expect(h.err.join("\n")).not.toContain("kunne ikke lese");
    expect(h.touches()).toBe(0);

    h = harness({ stdin: () => { throw new NotUtf8Error("not_utf8"); } });
    expect(await run(["import", "--tenant", T, "--stdin"], h)).toBe(2);
    expect(h.err[0]).toBe("avvist: invalid_input:pack_not_utf8");
    expect(h.err.join("\n")).not.toContain("kunne ikke lese");
    expect(h.touches()).toBe(0);

    h = harness({ files: { "/d.json": "{}" }, readError: (path) => (path === "/q/kilde.txt" ? new NotUtf8Error("not_utf8") : undefined) });
    expect(await run(["import", "--tenant", T, "--file", "/d.json", "--quarantine", "src-a=/q/kilde.txt"], h)).toBe(2);
    expect(h.err[0]).toBe("avvist: invalid_input:quarantine_not_utf8");
    expect(h.err[1]).toContain("src-a");
    expect(h.err.join("\n")).not.toContain("kunne ikke lese");
    expect(h.touches()).toBe(0);

    // en annen lesefeil (her: filen finnes ikke) er fortsatt den generelle meldingen, ikke en UTF-8-avvisning
    h = harness({ files: {} });
    expect(await run(["import", "--tenant", T, "--file", "/mangler.json"], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese utkastet");
    expect(h.err.join("\n")).not.toContain("pack_not_utf8");
  });

  it("en BOM først i utkastet tåles (men ugyldig JSON etter den gjør det ikke)", async () => {
    const h = harness({ stdin: String.fromCharCode(0xfeff) + "ikke json" });
    expect(await run(["import", "--tenant", T, "--stdin"], h)).toBe(2);
    expect(h.err.join("\n")).toContain("ikke gyldig JSON");
  });

  it("eval-register og publish: dossieret og godkjenningen leses med hvert sitt faste tak, FØR databasen; ugyldig JSON, ikke-UTF-8 og uleselig fil gir exit 2 og innholdet gjengis aldri", async () => {
    expect(MAX_SUBMISSION_BYTES).toBe(4_194_304);
    expect(MAX_APPROVAL_BYTES).toBe(65_536);
    const SECRETISH = "SYNTETISK-GODKJENNINGSTEKST-SOM-IKKE-SKAL-SKRIVES";
    const evalArgs = ["eval-register", "--tenant", T, "--version", VERSION, "--stdin"];
    const publishArgs = ["publish", "--tenant", T, "--version", VERSION, "--approval-stdin", "--confirm", T];
    for (const [argv, cap, label] of [[evalArgs, 4_194_304, "eval-dossieret"], [publishArgs, 65_536, "godkjenningen"]] as const) {
      let h = harness({ stdin: `{"a": ${SECRETISH} ,}` });
      expect(await run([...argv], h), label).toBe(2);
      expect(h.caps).toEqual({ readFile: [], readStdin: [cap] });
      expect(h.err.join("\n")).toContain(`${label} er ikke gyldig JSON`);
      expect(h.err.join("\n")).not.toContain(SECRETISH);
      expect(h.touches()).toBe(0);
      h = harness({ stdin: () => { throw new NotUtf8Error("not_utf8"); } });
      expect(await run([...argv], h), label).toBe(2);
      expect(h.err[0]).toMatch(/^avvist: invalid_input:(submission|approval)_not_utf8$/);
      expect(h.touches()).toBe(0);
      h = harness({ stdin: () => { throw new FileLimitError("stream_too_large"); } });
      expect(await run([...argv], h), label).toBe(2);
      expect(h.err.join("\n")).toContain(`kunne ikke lese ${label}`);
      expect(h.err.join("\n")).toContain(`høyst ${cap} byte`);
      expect(h.touches()).toBe(0);
    }
    let h = harness({ files: { "/a.json": "ikke json" } });
    expect(await run(["publish", "--tenant", T, "--version", VERSION, "--approval-file", "/a.json"], h)).toBe(2);
    expect(h.caps).toEqual({ readFile: [65_536], readStdin: [] });
    h = harness({ files: {} });
    expect(await run(["eval-register", "--tenant", T, "--version", VERSION, "--file", "/mangler.json"], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese eval-dossieret");
    expect(h.touches()).toBe(0);
  });
});

describe("C: utskriften er terminalsikker (MC-4a), og pakketekst skrives aldri", () => {
  it("hver linje går gjennom terminalSafe: et argument med ESC, retningstegn eller usynlige tegn når aldri terminalen rått", async () => {
    const hostile = `--${ESC}[31mrod${RLO}${ZWSP}`;
    const h = harness();
    expect(await run(["status", "--tenant", T, hostile], h)).toBe(2);
    for (const line of h.err) expect(terminalSafe(line), line).toBe(line);
    expect(h.err.join("\n")).not.toContain(ESC);
    expect(h.err.join("\n")).not.toContain(RLO);
    const h2 = harness();
    expect(await run([`kommando${ESC}${RLO}`], h2)).toBe(2);
    expect(h2.err.join("\n")).not.toContain(ESC);
    expect(h2.err.join("\n")).toContain("\\u{1b}");
  });

  it("guardedIo sender `raw` urørt (kun den eksporterte pakkens JSON) og alt annet gjennom terminalSafe", () => {
    const seen: string[] = [];
    const io: ExpertRegistryIo = { out: (l) => seen.push(`out:${l}`), err: (l) => seen.push(`err:${l}`), raw: (t) => seen.push(`raw:${t}`) };
    const guarded = guardedIo(io);
    guarded.out(`a${ESC}b`);
    guarded.err(`c${RLO}d`);
    guarded.raw(`{"x":1}\n`);
    expect(seen).toEqual(["out:a\\u{1b}b", "err:c\\u{202e}d", 'raw:{"x":1}\n']);
  });

  it("jsonTerminalSafe: styre-, retnings- og usynlige tegn blir JSON-escape (samme verdi), linjeskift og vanlig tekst (æøå, emoji) er urørt, og resultatet er gyldig JSON", () => {
    const tricky = [
      "ren tekst æøå ÅØÆ",
      `rlo${RLO}tegn`,
      `nullbredde${ZWSP}x`,
      `del${String.fromCharCode(0x7f)}c1${String.fromCharCode(0x85)}`,
      `linje${String.fromCharCode(0x2028)}skille${String.fromCharCode(0x2029)}`,
      `bom${String.fromCharCode(0xfeff)}x`,
      `tagg${String.fromCodePoint(0xe0041)}x`,
      `emoji ${String.fromCodePoint(0x1f600)} ok`,
      `esc${ESC}[0m`,
      "tab\tog\nlinjeskift"
    ];
    const value = { liste: tricky, nested: { [`nøkkel${RLO}`]: tricky[1] } };
    const text = JSON.stringify(value, null, 2);
    const safe = jsonTerminalSafe(text);
    expect(JSON.parse(safe)).toEqual(value);
    for (const ch of [ESC, RLO, ZWSP, String.fromCharCode(0x7f), String.fromCharCode(0x85), String.fromCharCode(0x2028), String.fromCharCode(0x2029), String.fromCharCode(0xfeff), String.fromCodePoint(0xe0041)]) {
      expect(safe, JSON.stringify(ch)).not.toContain(ch);
    }
    expect(safe).toContain("æøå");
    expect(safe).toContain(String.fromCodePoint(0x1f600));
    expect(safe).toContain("\n");
    // hver kodepunkt unntatt linjeskift er terminalsikkert
    for (const ch of safe) if (ch !== "\n") expect(terminalSafe(ch), JSON.stringify(ch)).toBe(ch);
    // en enslig surrogat (ugyldig UTF-16) blir også en escape
    const lone = jsonTerminalSafe(`"${String.fromCharCode(0xd800)}"`);
    expect(lone).not.toContain(String.fromCharCode(0xd800));
    expect(JSON.parse(lone)).toBe(String.fromCharCode(0xd800));
    // `JSON.stringify` escaper allerede ESC og de andre styretegnene under 0x20, så en rå ESC når kun funksjonen når den kalles direkte med ren tekst: den må likevel aldri slippe gjennom
    const raw = jsonTerminalSafe(`"a${ESC}[0mb${String.fromCharCode(0x07)}c"`);
    expect(raw).not.toContain(ESC);
    expect(raw).not.toContain(String.fromCharCode(0x07));
    expect(JSON.parse(raw)).toBe(`a${ESC}[0mb${String.fromCharCode(0x07)}c`);
  });

  it("describePlan: tellere og lukkede tilstander, ærlig om at den ordrette kontrollen ikke kjørte, og aldri pakketekst", () => {
    const base = {
      expert_id: "saas-pricing", version_id: VERSION, domain: "saas_pricing", new_expert: true, previous_version_id: null, claim_count: 3, source_count: 2, scope_kind: "company", risk_class: "low", memory_space_id: "business" as const,
      canonical_bytes: 1234, compile: { fields_scanned: 40, invisible_stripped: 0, neutralized_fields: 0, rejected_fields: 0, security_event: false, verbatim_checked: false }
    };
    const lines = describePlan(base).join("\n");
    expect(lines).toContain("ekspert: saas-pricing (ny)");
    expect(lines).toContain("ordrett-kontroll=ikke kjørt (ingen karantenekilder oppgitt)");
    expect(lines).not.toContain("MERK");
    const changed = describePlan({ ...base, new_expert: false, previous_version_id: VERSION, compile: { ...base.compile, neutralized_fields: 1, security_event: true, verbatim_checked: true } }).join("\n");
    expect(changed).toContain("finnes fra før");
    expect(changed).toContain("injeksjonsfunn=ja");
    expect(changed).toContain("ordrett-kontroll=kjørt");
    expect(changed).toContain("MERK: kompilatoren endret utkastet");
  });

  it("describeExport: KUN tellere per type; id-er og årsaker (som kan avsløre at en kilde finnes) vises aldri", () => {
    const lines = describeExport({
      version_id: VERSION,
      state: "registered",
      pack: { claims: [{}, {}], sources: [{}] } as never,
      excluded: [
        { kind: "source", id: "kilde-som-ikke-skal-nevnes", reasons: ["export_denied"] },
        { kind: "claim", id: "claim-som-ikke-skal-nevnes", reasons: ["source_excluded:kilde-som-ikke-skal-nevnes"] },
        { kind: "claim", id: "claim-to", reasons: ["source_excluded:kilde-som-ikke-skal-nevnes"] }
      ]
    }).join("\n");
    expect(lines).toContain("tas med: claims=2 kilder=1");
    expect(lines).toContain("utelatt av rettighetsfilteret: 3 (claim=2 source=1)");
    expect(lines).not.toContain("ikke-skal-nevnes");
    expect(lines).not.toContain("claim-to");
    expect(describeExport({ version_id: VERSION, state: "published", pack: null, excluded: [] }).join("\n")).toContain("ingenting");
  });

  it("describeExport: verifikasjonens regelnavn og advarsler vises, og ingenting når den er av", () => {
    const base = { version_id: VERSION, state: "registered" as const, pack: null, excluded: [] };
    const lines = describeExport({ ...base, verification: { withheld_rules: ["injection_detected", "unsupported_claim"], warnings: { source_stale: 2 } } }).join("\n");
    expect(lines).toContain("holdt tilbake av verifikasjonen etter regel: injection_detected, unsupported_claim");
    expect(lines).toContain("bruksadvarsler: source_stale=2");
    expect(describeExport({ ...base, verification: { withheld_rules: [], warnings: {} } }).join("\n")).toContain("verifikasjonen: ingen regler slo til og ingen bruksadvarsler");
    expect(describeExport({ ...base, verification: null }).join("\n")).not.toMatch(/verifikasjon|bruksadvars/);
  });

  it("describeUnexpectedError: kun navn og en kort kode, aldri meldingen (en databasefeil kan bære adresse, bruker eller verdier)", () => {
    const withCode = Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432 password=hunter2"), { code: "ECONNREFUSED" });
    expect(describeUnexpectedError(withCode)).toBe("Error ECONNREFUSED");
    expect(describeUnexpectedError(withCode)).not.toMatch(/10\.1\.2\.3|hunter2/);
    expect(describeUnexpectedError(new TypeError("x"))).toBe("TypeError");
    expect(describeUnexpectedError({ name: "Ond; rm -rf /", code: "a b" })).toBe("Error");
    expect(describeUnexpectedError(null)).toBe("Error");
    expect(describeUnexpectedError("streng")).toBe("Error");
  });
});

describe("D: filgrensene (vanlig fil, størrelsestak, eksklusiv opprettelse)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "wpex0b-io-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("readRegularFile: leser en liten vanlig fil, nekter en katalog, en enhet, en for stor fil og en som ikke finnes", () => {
    const file = join(dir, "liten.json");
    writeFileSync(file, '{"æ":1}');
    expect(readRegularFile(file, 100)).toBe('{"æ":1}');
    expect(() => readRegularFile(dir, 100)).toThrow();
    if (existsSync("/dev/zero")) expect(() => readRegularFile("/dev/zero", 100)).toThrow(FileLimitError);
    const big = join(dir, "stor.json");
    writeFileSync(big, "x".repeat(101));
    expect(() => readRegularFile(big, 100)).toThrow(FileLimitError);
    expect(readRegularFile(big, 101)).toHaveLength(101);
    expect(() => readRegularFile(join(dir, "finnes-ikke.json"), 100)).toThrow();
  });

  it("readStreamCapped: leser under taket (også flerbyte-tegn delt mellom delene), og avbryter så snart taket er passert", async () => {
    const encoded = Buffer.from("blåbærsyltetøy", "utf8");
    async function* split(): AsyncGenerator<Buffer> {
      yield encoded.subarray(0, 3); // midt i «å» (to byte)
      yield encoded.subarray(3);
    }
    expect(await readStreamCapped(split(), 1000)).toBe("blåbærsyltetøy");
    let consumed = 0;
    async function* endless(): AsyncGenerator<Buffer> {
      for (;;) {
        consumed += 1;
        yield Buffer.alloc(10, 97);
      }
    }
    await expect(readStreamCapped(endless(), 25)).rejects.toBeInstanceOf(FileLimitError);
    expect(consumed).toBe(3);
  });

  type Outcome = { kind: "none" | "limit" | "utf8" | "other"; message: string };
  const outcomeOf = (error: unknown): Outcome => ({ kind: error instanceof FileLimitError ? "limit" : error instanceof NotUtf8Error ? "utf8" : "other", message: (error as Error).message });
  const fileOutcome = (fn: () => unknown): Outcome => {
    try {
      fn();
    } catch (error) {
      return outcomeOf(error);
    }
    return { kind: "none", message: "" };
  };
  const streamOutcome = async (chunks: Buffer[], max: number): Promise<Outcome> => {
    try {
      await readStreamCapped(Readable.from(chunks), max);
    } catch (error) {
      return outcomeOf(error);
    }
    return { kind: "none", message: "" };
  };
  /** En leser som teller hvor mange byte som faktisk ble lest (for å bevise at lesingen er avgrenset, ikke bare kontrollert etterpå). */
  const countingReader = (): { read: (fd: number, buffer: Uint8Array, offset: number, length: number) => number; reads: number[] } => {
    const reads: number[] = [];
    return {
      reads,
      read: (fd, buffer, offset, length) => {
        const n = readSync(fd, buffer, offset, length, null);
        reads.push(n);
        return n;
      }
    };
  };
  const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

  // `Buffer` med bytene fra UTF-8-standarden som aldri er gyldige: hver for seg, og hver må gi en lukket feil i stedet for et erstatningstegn
  const NOT_UTF8: ReadonlyArray<readonly [string, number[]]> = [
    ["en fortsettelsesbyte som ikke er en fortsettelse", [0x61, 0xc3, 0x28]],
    ["en frittstående fortsettelsesbyte", [0x80]],
    ["en flerbytesekvens som er avkuttet på slutten", [0x61, 0xe2, 0x82]],
    ["en overlang koding", [0xc0, 0xaf]],
    ["en kodet surrogat", [0xed, 0xa0, 0x80]],
    ["byte som aldri forekommer i UTF-8", [0xff, 0xfe]]
  ];

  it("gyldig UTF-8 (æøå, emoji, sammensatte tegn og en BOM) leses uendret fra fil og strøm, og BOM-en beholdes for CLI-en å fjerne", async () => {
    const text = `{"t":"æøå ${String.fromCodePoint(0x1f600)} e${String.fromCharCode(0x301)} ${String.fromCharCode(0xe9)}"}`;
    const bom = String.fromCharCode(0xfeff);
    const file = join(dir, "gyldig-utf8.json");
    writeFileSync(file, text);
    expect(readRegularFile(file, 1000)).toBe(text);
    writeFileSync(file, bom + text);
    expect(readRegularFile(file, 1000)).toBe(bom + text);
    expect(await readStreamCapped(Readable.from([Buffer.from(text, "utf8")]), 1000)).toBe(text);
    expect(await readStreamCapped(Readable.from([Buffer.from(bom + text, "utf8")]), 1000)).toBe(bom + text);
    // et erstatningstegn som faktisk står i teksten (gyldig UTF-8) er innholdet og beholdes; det er kun ugyldige bytefølger som avvises
    const replacement = String.fromCharCode(0xfffd);
    writeFileSync(file, `a${replacement}b`);
    expect(readRegularFile(file, 1000)).toBe(`a${replacement}b`);
    expect(await readStreamCapped(Readable.from([Buffer.from(`a${replacement}b`, "utf8")]), 1000)).toBe(`a${replacement}b`);
  });

  it.each(NOT_UTF8)("%s: filen og strømmen avvises med den lukkede UTF-8-feilen (aldri en stille erstatning med U+FFFD)", async (_label, bytes) => {
    const file = join(dir, "ikke-utf8.bin");
    writeFileSync(file, Buffer.from(bytes));
    expect(fileOutcome(() => readRegularFile(file, 1000))).toEqual({ kind: "utf8", message: "not_utf8" });
    expect(await streamOutcome([Buffer.from(bytes)], 1000)).toEqual({ kind: "utf8", message: "not_utf8" });
    // også når den ugyldige sekvensen er delt mellom to deler av strømmen
    const middle = Math.max(1, bytes.length - 1);
    expect(await streamOutcome([Buffer.from(bytes.slice(0, middle)), Buffer.from(bytes.slice(middle))], 1000)).toEqual({ kind: "utf8", message: "not_utf8" });
  });

  it("taket gjelder byte (ikke tegn): nøyaktig taket er lov, én byte over gir pack_too_large, og taket 0 tillater kun en tom fil", async () => {
    const exact = join(dir, "eksakt.json");
    writeFileSync(exact, "x".repeat(100));
    expect(readRegularFile(exact, 100)).toHaveLength(100);
    writeFileSync(exact, "x".repeat(101));
    expect(fileOutcome(() => readRegularFile(exact, 100))).toEqual({ kind: "limit", message: "pack_too_large" });
    const multi = join(dir, "flerbyte.json");
    writeFileSync(multi, "æ".repeat(50));
    expect(readRegularFile(multi, 100)).toHaveLength(50);
    writeFileSync(multi, "æ".repeat(51));
    expect(fileOutcome(() => readRegularFile(multi, 100))).toEqual({ kind: "limit", message: "pack_too_large" });
    const empty = join(dir, "tom.json");
    writeFileSync(empty, "");
    expect(readRegularFile(empty, 0)).toBe("");
    writeFileSync(empty, "x");
    expect(fileOutcome(() => readRegularFile(empty, 0))).toEqual({ kind: "limit", message: "pack_too_large" });
    // strømmen: samme tak, samme lukkede kode
    expect(await readStreamCapped(Readable.from([Buffer.from("x".repeat(100))]), 100)).toHaveLength(100);
    expect(await streamOutcome([Buffer.from("x".repeat(101))], 100)).toEqual({ kind: "limit", message: "pack_too_large" });
  });

  it("lesingen er avgrenset: aldri mer enn taket + 1 byte leses, uansett hvor stor filen er", () => {
    const big = join(dir, "stor-for-lesing.bin");
    writeFileSync(big, Buffer.alloc(1_000_000, 0x61));
    const small = countingReader();
    expect(fileOutcome(() => readRegularFile(big, 10, small.read))).toEqual({ kind: "limit", message: "pack_too_large" });
    expect(sum(small.reads)).toBe(11);
    // et tak midt i en stor lesedel: lesingen stopper på taket + 1, ikke etter hele delen
    const medium = countingReader();
    expect(fileOutcome(() => readRegularFile(big, 70_000, medium.read))).toEqual({ kind: "limit", message: "pack_too_large" });
    expect(sum(medium.reads)).toBe(70_001);
    // en fil under taket leses til slutt (siste lesing gir 0 byte)
    const whole = countingReader();
    expect(readRegularFile(big, 1_000_000, whole.read)).toHaveLength(1_000_000);
    expect(sum(whole.reads)).toBe(1_000_000);
    expect(whole.reads.at(-1)).toBe(0);
  });

  it("en katalog, en enhet (/dev/zero) og en FIFO er ikke vanlige filer: lukket kode uten at noe leses, og uten å henge", () => {
    const none = countingReader();
    expect(fileOutcome(() => readRegularFile(dir, 100, none.read))).toEqual({ kind: "limit", message: "not_a_regular_file" });
    if (existsSync("/dev/zero")) expect(fileOutcome(() => readRegularFile("/dev/zero", 100, none.read))).toEqual({ kind: "limit", message: "not_a_regular_file" });
    const fifo = join(dir, "ror.fifo");
    execFileSync("mkfifo", [fifo]);
    expect(fileOutcome(() => readRegularFile(fifo, 100, none.read))).toEqual({ kind: "limit", message: "not_a_regular_file" });
    expect(none.reads).toEqual([]);
  });

  // procfs-filer oppgir størrelse 0 men gir data: en kontroll av `fstat.size` alene ville sluppet dem gjennom
  const PROC_FILE = "/proc/self/status";
  const procUsable = process.platform === "linux" && existsSync(PROC_FILE) && statSync(PROC_FILE).size === 0;
  it.skipIf(!procUsable)("en vanlig fil som oppgir størrelse 0 men gir data (procfs) bryter taket likevel: avgrenset lesing, ikke tillit til fstat", () => {
    expect(statSync(PROC_FILE).size).toBe(0);
    expect(fileOutcome(() => readRegularFile(PROC_FILE, 10))).toEqual({ kind: "limit", message: "pack_too_large" });
    expect(readRegularFile(PROC_FILE, 1_000_000)).toContain("Name:");
  });

  it("CLI-en kobler de ekte lesefunksjonene til taket ved kallestedet: et utkast på nøyaktig MAX_DRAFT_BYTES leses (og stoppes først av JSON-parseren), ett byte mer avvises før noe tolkes (fil og stdin), og det samme gjelder en karantenekilde over taket", async () => {
    const padded = (bytes: number): string => `${" ".repeat(bytes - 9)}ikke json`;
    const real = (h: Harness, stdin = ""): Harness => {
      h.ctx.readFile = readRegularFile;
      h.ctx.readStdin = (maxBytes) => readStreamCapped(Readable.from([stdin]), maxBytes);
      return h;
    };
    const atCap = join(dir, "utkast-ved-taket.json");
    writeFileSync(atCap, padded(MAX_DRAFT_BYTES));
    const overCap = join(dir, "utkast-over-taket.json");
    writeFileSync(overCap, padded(MAX_DRAFT_BYTES + 1));
    let h = real(harness());
    expect(await run(["import", "--tenant", T, "--file", atCap], h)).toBe(2);
    expect(h.err.join("\n")).toContain("ikke gyldig JSON");
    expect(h.err.join("\n")).not.toContain("kunne ikke lese");
    h = real(harness());
    expect(await run(["import", "--tenant", T, "--file", overCap], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese utkastet");
    expect(h.err.join("\n")).not.toContain("ikke gyldig JSON");
    expect(h.touches()).toBe(0);
    h = real(harness(), padded(MAX_DRAFT_BYTES));
    expect(await run(["import", "--tenant", T, "--stdin"], h)).toBe(2);
    expect(h.err.join("\n")).toContain("ikke gyldig JSON");
    expect(h.err.join("\n")).not.toContain("kunne ikke lese");
    h = real(harness(), padded(MAX_DRAFT_BYTES + 1));
    expect(await run(["import", "--tenant", T, "--stdin"], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese utkastet");
    expect(h.err.join("\n")).not.toContain("ikke gyldig JSON");
    expect(h.touches()).toBe(0);
    // en karantenekilde ett byte over taket avvises før noe tolkes og før databasen
    const small = join(dir, "d.json");
    writeFileSync(small, "{}");
    const quarantineOver = join(dir, "karantene-over-taket.txt");
    writeFileSync(quarantineOver, "a".repeat(MAX_QUARANTINE_BYTES + 1));
    h = real(harness());
    expect(await run(["import", "--tenant", T, "--file", small, "--quarantine", `src-a=${quarantineOver}`], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese karantenekilden src-a");
    expect(h.touches()).toBe(0);
    // en ekte lesefeil (filen finnes ikke; feilen har en `code`) er en lesefeil, aldri en «ikke UTF-8»-avvisning
    h = real(harness());
    expect(await run(["import", "--tenant", T, "--file", join(dir, "finnes-ikke.json")], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese utkastet");
    expect(h.err.join("\n")).not.toContain("pack_not_utf8");
    expect(h.touches()).toBe(0);
    h = real(harness());
    expect(await run(["import", "--tenant", T, "--file", small, "--quarantine", `src-a=${join(dir, "finnes-ikke.txt")}`], h)).toBe(2);
    expect(h.err.join("\n")).toContain("kunne ikke lese karantenekilden src-a");
    expect(h.err.join("\n")).not.toContain("quarantine_not_utf8");
    expect(h.touches()).toBe(0);
  });

  it("openNewFile: oppretter en NY fil med modus 0600, skriver aldri over en eksisterende fil (heller ikke via en symbolsk lenke), og abort fjerner den", () => {
    const target = join(dir, "ny.json");
    const handle = openNewFile(target);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    handle.write('{"ok":true}\n');
    expect(readFileSync(target, "utf8")).toBe('{"ok":true}\n');
    // finnes fra før: nektes, og innholdet er urørt
    expect(() => openNewFile(target)).toThrow();
    expect(readFileSync(target, "utf8")).toBe('{"ok":true}\n');
    // en symbolsk lenke (også en hengende) følges aldri
    const victim = join(dir, "offer.txt");
    writeFileSync(victim, "uendret");
    const link = join(dir, "lenke.json");
    symlinkSync(victim, link);
    expect(() => openNewFile(link)).toThrow();
    expect(readFileSync(victim, "utf8")).toBe("uendret");
    const dangling = join(dir, "hengende.json");
    symlinkSync(join(dir, "finnes-ikke-enda.txt"), dangling);
    expect(() => openNewFile(dangling)).toThrow();
    expect(existsSync(join(dir, "finnes-ikke-enda.txt"))).toBe(false);
    // abort fjerner den tomme filen
    const aborted = join(dir, "avbrutt.json");
    const second = openNewFile(aborted);
    expect(existsSync(aborted)).toBe(true);
    second.abort();
    expect(existsSync(aborted)).toBe(false);
    // en manglende katalog gir en feil, ikke en stille opprettelse
    mkdirSync(join(dir, "under"));
    expect(() => openNewFile(join(dir, "mangler", "x.json"))).toThrow();
  });
});

describe("E: statiske vakter for koblingen (kun CLI-en bruker registeret; api og worker er urørt)", () => {
  const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const read = (rel: string): string => readFileSync(join(root, rel), "utf8");
  const code = (rel: string): string => read(rel).split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*")).join("\n");

  it("CLI-logikken leser aldri miljøet selv (flagget kommer inn som ctx.env), skriver ikke til konsollen og importerer ikke biblioteket eller en leverandør", () => {
    const cli = code("apps/api/src/expert-registry-cli.ts");
    expect(cli).not.toMatch(/process\.env|process\.exit|console\./);
    expect(cli).not.toMatch(/@jarvis\/expertise|adminConfigFromEnv|from "node:/);
    // pg er kun en TYPE her (pool-typen); en verdiimport av drivere ville gjort CLI-logikken avhengig av en leverandør
    expect(cli.split("\n").filter((l) => /from "pg"/.test(l)).every((l) => l.startsWith("import type "))).toBe(true);
    expect(cli).toContain('from "@jarvis/expert-registry/writer"');
    expect(code("apps/api/src/expert-registry-io.ts")).not.toMatch(/@jarvis\/|process\.env|console\./);
  });

  it("prosess-inngangen kobler til som RUNTIME-rollen (aldri admin), feiler lukket på en usikker rolle, og importerer ikke skrivefladen", () => {
    const main = code("apps/api/src/expert-registry-main.ts");
    expect(main).toMatch(/createPool\(configFromEnv\(\)\)/);
    expect(main).not.toMatch(/adminConfigFromEnv|JARVIS_DB_ADMIN/);
    expect(main).toMatch(/assertRuntimeCredentialsConfigured\(\)/);
    expect(main).toMatch(/await assertRuntimeRoleSafe\(pool\)/);
    expect(main).not.toContain("expert-registry/writer");
    expect(main.indexOf("assertRuntimeRoleSafe(pool)")).toBeLessThan(main.indexOf("runExpertRegistryCli("));
    expect(read("apps/api/src/expert-registry-main.ts").split("\n").find((l) => l.startsWith("import "))).toBe('import "./normalize-env.ts";');
  });

  it("api, worker, server og verktøygatewayen nevner hverken registeret eller flagget (byte-like med main i alt som kjører i drift)", () => {
    for (const rel of ["apps/api/src/main.ts", "apps/api/src/worker-main.ts", "apps/api/src/server.ts"]) {
      const text = read(rel);
      expect(text, rel).not.toMatch(/expert-registry|JARVIS_EXPERTISE|expertise/i);
    }
    const gateway = read("modules/tool-gateway/src/gateway.ts");
    expect(gateway).not.toMatch(/expert-registry|JARVIS_EXPERTISE/);
  });

  it("flagget står KUN i migrate-blokken (aldri api, worker, voice eller browser), i compose én gang, og dokumentert i .env.example", async () => {
    const { SERVICE_ENV } = (await import(pathToFileURL(resolve(root, "infra/local/service-env.mjs")).href)) as { SERVICE_ENV: Record<string, string[]> };
    expect(SERVICE_ENV["migrate"]).toContain("JARVIS_EXPERTISE");
    for (const service of ["api", "worker", "voice", "browser"]) expect(SERVICE_ENV[service], service).not.toContain("JARVIS_EXPERTISE");
    const compose = read("infra/local/docker-compose.yml").split("\n");
    const at = compose.map((l, i) => (l.includes("JARVIS_EXPERTISE:") ? i : -1)).filter((i) => i >= 0);
    expect(at).toHaveLength(1);
    const header = compose.slice(0, at[0]).reverse().find((l) => /^ {2}[a-z][a-z0-9-]*:\s*$/.test(l));
    expect(header?.trim()).toBe("migrate:");
    expect(read(".env.example")).toMatch(/^# JARVIS_EXPERTISE=false$/m);
  });
});
