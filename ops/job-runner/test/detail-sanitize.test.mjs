import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { DockerClient } from "../lib/docker.mjs";
import * as errors from "../lib/errors.mjs";
import { HostGit } from "../lib/git.mjs";
import { SecretRegistry } from "../lib/log.mjs";

/**
 * SECFIX11-fix1, F2 + F3 (funn A-M2 = B-LOW-2, A-L1, A-L2, B-INFO-N6).
 *
 * F2: `cleanUntrustedText` skal fjerne ALLE usynlige/formaterende kodepunkter (kategoriene Cc, Cf, Zl, Zp, Co, Cn og de
 *     Default_Ignorable-tegnene som ikke ligger i dem), ikke bare en håndplukket liste. Bevist mot HELE Unicode med en egenskapstest.
 * F3: ÉN felles rekkefølge for hver tekst som ender i en `detail`: rens (limer sammen det usynlige tegn delte) -> rediger hemmeligheter ->
 *     skjul interne stier -> kutt -> rens igjen. Før stod redigeringen FØR renseren i `DockerClient.detail` og `HostGit.sanitize`.
 *
 * Alle hemmeligheter her er falske og settes sammen under kjøring; ingen er leverandørformede.
 */

const { RunnerError, cleanUntrustedText } = errors;
const cp = (/** @type {number} */ n) => String.fromCodePoint(n);
const hex = (/** @type {number} */ n) => `U+${n.toString(16).toUpperCase().padStart(4, "0")}`;
const SECRET = ["fake", "token", "for", "test", "9z8y7x"].join("-");
const registryWith = (/** @type {string[]} */ ...secrets) => {
  const registry = new SecretRegistry();
  for (const secret of secrets) registry.add(secret);
  return registry;
};
/** `SECRET` med `ch` midt i (de første 8 tegnene, så tegnet, så resten). */
const splitBy = (/** @type {string} */ ch) => `${SECRET.slice(0, 8)}${ch}${SECRET.slice(8)}`;

describe("F2: cleanUntrustedText fjerner usynlige og formaterende kodepunkter etter KATEGORI, ikke en håndplukket liste", () => {
  const stripped = (/** @type {number} */ n) => cleanUntrustedText(`a${cp(n)}b`);

  /** Ett representativt tegn per gruppe (endepunkter og midtpunkter). `ab` = tegnet er borte og naboene er limt sammen. */
  const GROUPS = /** @type {Array<[string, number[]]>} */ ([
    ["Cc (kontroll): C0, DEL, C1", [0x01, 0x1f, 0x7f, 0x85, 0x9f]],
    ["Cf (format): soft hyphen, arabiske/syriske tallmerker, musikk-formattegn, BOM/ZWNBSP (U+FEFF: usynlig, men `\\s` i JS), språk-/tagtegn", [0xad, 0x600, 0x6dd, 0x70f, 0x110bd, 0x1d173, 0xfeff, 0xe0001, 0xe0020, 0xe007f]],
    ["Co (privat bruk): BMP, plan 15 og plan 16", [0xe000, 0xf8ff, 0xf0000, 0x10fffd]],
    ["Cn (ikke tildelt; ikke-tegn er varig utildelt)", [0xfdd0, 0xfdef, 0xfffe, 0xffff, 0x1fffe, 0x10ffff]],
    ["Cn + Default_Ignorable (reservert, men usynlig)", [0x2065, 0xfff0, 0xfff8, 0xe0000, 0xe0002, 0xe0080]],
    ["utenfor kategoriene, men usynlige: CGJ, hangul-fyllere, khmer-vokaler, mongolske variasjonsvelgere, braille-blank, objekt-erstatning", [0x34f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d, 0x180f, 0x3164, 0xffa0, 0x2800, 0xfffc]],
    ["variasjonsvelgere (endepunkter)", [0xfe00, 0xfe0f, 0xe0100, 0xe01ef]]
  ]);
  for (const [name, points] of GROUPS) {
    it(`${name}: fjernes`, () => {
      for (const n of points) expect(stripped(n), hex(n)).toBe("ab");
    });
  }

  it("variasjonsvelgerne U+FE00-FE0F og U+E0100-E01EF fjernes i HELE områdene (ingen off-by-one i endepunktene)", () => {
    for (let n = 0xfe00; n <= 0xfe0f; n += 1) expect(stripped(n), hex(n)).toBe("ab");
    for (let n = 0xe0100; n <= 0xe01ef; n += 1) expect(stripped(n), hex(n)).toBe("ab");
    // naboene utenfor områdene er IKKE variasjonsvelgere: U+FE10 (vertikal komma) og U+FDFF-ish synlige tegn skal bestå
    expect(stripped(0xfe10)).toBe(`a${cp(0xfe10)}b`);
    expect(stripped(0xe01f0), "U+E01F0 er ikke tildelt (Cn) og fjernes uansett").toBe("ab");
  });

  it("hele tag-blokken U+E0000-E007F (skjult ASCII-smugling) fjernes, hvert kodepunkt og som sammenhengende skjult tekst", () => {
    for (let n = 0xe0000; n <= 0xe007f; n += 1) expect(stripped(n), hex(n)).toBe("ab");
    const hidden = Array.from("hemmelig").map((c) => cp(0xe0000 + (c.codePointAt(0) ?? 0))).join("");
    expect(cleanUntrustedText(`ok${cp(0xe0001)}${hidden}${cp(0xe007f)}`)).toBe("ok");
  });

  it("egenskapstest over HELE Unicode: det som overlever er NØYAKTIG de synlige kodepunktene (L, M, N, P, S) som ikke er Default_Ignorable (og ikke U+2800/U+FFFC)", () => {
    const VISIBLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;
    const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;
    const WHITESPACE = /^\s$/u;
    const chunks = /** @type {string[][]} */ ([[]]);
    const expected = [];
    for (let n = 0; n <= 0x10ffff; n += 1) {
      if (n >= 0xd800 && n <= 0xdfff) continue; // surrogater har egen test under
      const ch = cp(n);
      // SYNLIG whitespace blir ETT mellomrom (egen test) og hoppes over. SECFIX11-fix2 F4: U+FEFF er `\s` i JS men USYNLIG (Default_Ignorable) og skal FJERNES: den er med her.
      if (WHITESPACE.test(ch) && !DEFAULT_IGNORABLE.test(ch)) continue;
      const last = /** @type {string[]} */ (chunks[chunks.length - 1]);
      if (last.length >= 60_000) chunks.push([ch]);
      else last.push(ch);
      if (VISIBLE.test(ch) && !DEFAULT_IGNORABLE.test(ch) && n !== 0x2800 && n !== 0xfffc) expected.push(ch);
    }
    // hver del er under inndatataket, så alt behandles
    const survived = chunks.map((chunk) => cleanUntrustedText(chunk.join(""), Number.MAX_SAFE_INTEGER)).join("");
    expect(Array.from(survived).length).toBe(expected.length);
    expect(survived === expected.join("")).toBe(true);
    // og eksplisitt: ingen Default_Ignorable overlever, og ingen kontroll-/format-/privat-/ikke-tildelt-tegn
    for (const ch of survived) {
      expect(DEFAULT_IGNORABLE.test(ch), hex(ch.codePointAt(0) ?? 0)).toBe(false);
      expect(/^[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Cs}]$/u.test(ch), hex(ch.codePointAt(0) ?? 0)).toBe(false);
    }
  });

  it("enslige surrogater fjernes (aldri velformet tekst som kan feile i UTF-8/JSON), men gyldige surrogatpar (astrale tegn) består", () => {
    const lone = String.fromCharCode(0xd800);
    const loneLow = String.fromCharCode(0xdc00);
    expect(cleanUntrustedText(`a${lone}b${loneLow}c`)).toBe("abc");
    expect(cleanUntrustedText(`a${cp(0x1f600)}b`)).toBe(`a${cp(0x1f600)}b`);
    expect(cleanUntrustedText(`${lone}${cp(0x1f600)}`)).toBe(cp(0x1f600));
  });

  it("vanlig tekst er uendret: ASCII, tegnsetting, norske bokstaver, kombinerende aksent, CJK, hangul-staveler og emoji", () => {
    const samples = [
      "fatal: not a git repository (or any of the parent directories): .git",
      "æøåÆØÅ blåbærsyltetøy",
      `e${cp(0x301)} naïve café`,
      "日本語のテキスト",
      "한글 텍스트",
      `ok ${cp(0x1f600)} ${cp(0x2764)}`,
      "a-b_c.d:e/f\\g(h)[i]{j}'k\"l<m>n=o+p*q&r%s$t#u@v!w?x,y;z~`^|"
    ];
    for (const sample of samples) expect(cleanUntrustedText(sample), sample).toBe(sample);
  });

  it("whitespace (alle varianter) blir ETT mellomrom, også når fjerningen av et usynlig tegn gjør at to mellomrom støter sammen", () => {
    expect(cleanUntrustedText("a\t\n\r\n b")).toBe("a b");
    expect(cleanUntrustedText(`a${cp(0xa0)}${cp(0x2003)}${cp(0x3000)}b`)).toBe("a b");
    expect(cleanUntrustedText(`a ${cp(0x200b)} b`)).toBe("a b");
    expect(cleanUntrustedText(`  ${cp(0x200b)}  a${cp(0xe0041)}  `)).toBe("a");
    expect(cleanUntrustedText(`a${cp(0x34f)}${cp(0x200b)}b`)).toBe("ab");
  });

  it("SECFIX11-fix2 F4: U+FEFF er `\\s` i JS men USYNLIG: den FJERNES (limer sammen) og blir aldri et mellomrom, på alle plasser og ved flere forekomster; synlig whitespace rundt den gir fortsatt ETT mellomrom", () => {
    const bom = cp(0xfeff);
    expect(cleanUntrustedText(`a${bom}b`)).toBe("ab");
    expect(cleanUntrustedText(`${bom}a${bom}b${bom}${bom}c${bom}`)).toBe("abc");
    expect(cleanUntrustedText(`a ${bom} b`)).toBe("a b");
    expect(cleanUntrustedText(`a${bom}\n${bom}b`)).toBe("a b");
    expect(cleanUntrustedText(`a${bom}${cp(0xa0)}${bom}b`)).toBe("a b");
    expect(cleanUntrustedText(`${bom}${bom}`)).toBe("");
    expect(cleanUntrustedText(`  ${bom}  a  ${bom}`)).toBe("a");
  });

  it("lengdetaket gjelder ETTER fjerning, på kodepunktgrense (200 som standard), og 0 gir tom streng", () => {
    expect(Array.from(cleanUntrustedText("x".repeat(500)))).toHaveLength(errors.MAX_DETAIL_LENGTH);
    expect(errors.MAX_DETAIL_LENGTH).toBe(200);
    expect(cleanUntrustedText("x".repeat(500), 17)).toBe("x".repeat(17));
    expect(cleanUntrustedText("abc", 0)).toBe("");
    // 150 usynlige tegn FØR synlig tekst: kuttes ikke på de usynlige (strip kommer før kutt)
    expect(cleanUntrustedText(`${cp(0x200b).repeat(150)}${"B".repeat(100)}`, 120)).toBe("B".repeat(100));
    expect(cleanUntrustedText(`${cp(0xe0041).repeat(300)}${"C".repeat(30)}`)).toBe("C".repeat(30));
  });

  it("RunnerError.detail går gjennom samme rensing (tag-blokken, variasjonsvelgere, privat bruk), og forblir udefinert uten detail", () => {
    const hostile = `fail${cp(0xe0041)}${cp(0xfe0f)}${cp(0xf0000)}${cp(0x3164)}${cp(0x2800)} done`;
    const error = new RunnerError("x", 422, hostile);
    expect(error.detail).toBe("fail done");
    expect(new RunnerError("x", 422).detail).toBeUndefined();
  });

  it("kappingen bygger ingen kodepunkt-array av hele teksten (ingen Array.from på en stor streng), og en stor inndata kuttes på kodepunktgrense uten etterfølgende mellomrom", () => {
    const spy = vi.spyOn(Array, "from");
    try {
      const out = cleanUntrustedText("y ".repeat(300_000));
      expect(out).toBe("y ".repeat(100).trimEnd());
      expect(spy.mock.calls.some(([arg]) => typeof arg === "string" && arg.length > 1_000)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("F3: rens -> rediger -> skjul stier -> kutt -> rens igjen (redactedDetail)", () => {
  /** Tegn som deler en hemmelighet uten å være whitespace (whitespace blir ETT mellomrom og limer ikke). */
  const INVISIBLES = /** @type {Array<[string, string]>} */ ([
    ["SOH (Cc)", cp(0x01)], ["ESC (Cc)", cp(0x1b)], ["NEL (C1)", cp(0x85)], ["ZWSP (Cf)", cp(0x200b)], ["RLO (Cf)", cp(0x202e)],
    ["tagtegn (Cf)", cp(0xe0041)], ["VS16", cp(0xfe0f)], ["hangul-fyller", cp(0x3164)], ["CGJ", cp(0x34f)], ["privat bruk (Co)", cp(0xf0000)], ["ikke-tegn (Cn)", cp(0xfffe)],
    ["BOM/ZWNBSP (Cf, men `\\s` i JS)", cp(0xfeff)]
  ]);

  it("redactedDetail finnes og er den ene veien (eksport fra lib/errors.mjs)", () => {
    expect(typeof errors.redactedDetail).toBe("function");
  });

  it("en hemmelighet delt av et usynlig tegn limes sammen FØR redigeringen og maskeres (A-L1/A-L2)", () => {
    const registry = registryWith(SECRET);
    for (const [name, ch] of INVISIBLES) {
      expect(errors.redactedDetail(`fail ${splitBy(ch)} slutt`, { registry }), name).toBe("fail [REDACTED] slutt");
    }
    // delt flere ganger, og to forekomster
    expect(errors.redactedDetail(`${SECRET.slice(0, 5)}${cp(1)}${SECRET.slice(5, 12)}${cp(0x200b)}${SECRET.slice(12)} og ${SECRET}`, { registry })).toBe("[REDACTED] og [REDACTED]");
  });

  it("SECFIX11-fix2 F4: U+FEFF (usynlig, men `\\s` i JS) limer sammen som de andre usynlige tegnene, alene, flere ganger og blandet med dem; to forekomster er begge maskert", () => {
    const registry = registryWith(SECRET);
    const bom = cp(0xfeff);
    expect(errors.redactedDetail(`fail ${splitBy(bom)} slutt`, { registry })).toBe("fail [REDACTED] slutt");
    expect(errors.redactedDetail(`${bom}${SECRET.slice(0, 3)}${bom}${bom}${SECRET.slice(3, 9)}${bom}${SECRET.slice(9)}${bom}`, { registry })).toBe("[REDACTED]");
    expect(errors.redactedDetail(`${SECRET.slice(0, 5)}${cp(1)}${bom}${cp(0x200b)}${SECRET.slice(5)} og ${splitBy(bom)}`, { registry })).toBe("[REDACTED] og [REDACTED]");
    // med bevisst `registry: null` er det ren rensing: tegnet er borte, og hemmeligheten står igjen sammenhengende (ingenting å maskere med)
    expect(errors.redactedDetail(`x ${splitBy(bom)} y`, { registry: null })).toBe(`x ${SECRET} y`);
  });

  it("SECFIX11-fix2 F4: SYNLIG whitespace limes bevisst IKKE sammen (ett mellomrom, ikke fjernet): en hemmelighet delt av den maskeres ikke (PARTIAL (b) i runbooken)", () => {
    const registry = registryWith(SECRET);
    const VISIBLE_WHITESPACE = /** @type {Array<[string, string]>} */ ([
      ["mellomrom", " "], ["tab", "\t"], ["linjeskift", "\n"], ["CRLF", "\r\n"], ["NBSP", cp(0xa0)], ["ogham-mellomrom", cp(0x1680)], ["em-mellomrom", cp(0x2003)],
      ["linjeskille U+2028", cp(0x2028)], ["avsnittsskille U+2029", cp(0x2029)], ["smalt NBSP", cp(0x202f)], ["matematisk mellomrom", cp(0x205f)], ["ideografisk mellomrom", cp(0x3000)]
    ]);
    for (const [name, ch] of VISIBLE_WHITESPACE) {
      expect(errors.redactedDetail(`x ${splitBy(ch)} y`, { registry }), name).toBe(`x ${SECRET.slice(0, 8)} ${SECRET.slice(8)} y`);
      expect(cleanUntrustedText(`${SECRET.slice(0, 8)}${ch}${SECRET.slice(8)}`), name).toBe(`${SECRET.slice(0, 8)} ${SECRET.slice(8)}`);
    }
  });

  it("kuttet kommer ETTER redigeringen (S16): en hemmelighet som krysser kuttgrensen etterlater ingen prefiks", () => {
    const registry = registryWith(SECRET);
    const text = `${"A".repeat(15)}${SECRET}`;
    const out = errors.redactedDetail(text, { registry, max: 20 });
    expect(out).toBe(`${"A".repeat(15)}[REDA`);
    expect(out).not.toContain(SECRET.slice(0, 8));
    expect(out).not.toContain("fake");
    // standardtaket (200) og et tak på nøyaktig markørens grense
    expect(errors.redactedDetail(`${"A".repeat(190)}${SECRET}`, { registry })).toBe(`${"A".repeat(190)}[REDACTED]`);
    expect(errors.redactedDetail(`${"A".repeat(199)}${SECRET}`, { registry })).toBe(`${"A".repeat(199)}[`);
  });

  it("interne stier skjules FØR kuttet: en sti som krysser kuttgrensen etterlater ingen prefiks av den", () => {
    const scrub = [["/var/lib/jarvis-job-runner/jobs", "<jobs>"]];
    const out = errors.redactedDetail(`${"x".repeat(10)}/var/lib/jarvis-job-runner/jobs/abc/work`, { registry: null, scrub, max: 20 });
    expect(out).toBe("xxxxxxxxxx<jobs>/abc");
    expect(out).not.toContain("/var");
    expect(errors.redactedDetail("sti /var/lib/jarvis-job-runner/jobs/x og <jobs>", { registry: null, scrub })).toBe("sti <jobs>/x og <jobs>");
  });

  it("renser IGJEN etter redigering/skjuling: en erstatningstekst er heller ikke betrodd (linjeskift og usynlige tegn)", () => {
    const out = errors.redactedDetail("x /p/q y", { registry: null, scrub: [["/p/q", `A\n${cp(0x200b)}B${cp(0xe0041)}`]] });
    expect(out).toBe("x A B y");
  });

  it("med `registry: null` (bevisst, uten redigering) og uten scrub er det ren rensing og kutt; standardtak 200, eget tak respekteres; kutt på kodepunktgrense", () => {
    expect(errors.redactedDetail("a\nb", { registry: null })).toBe("a b");
    expect(Array.from(errors.redactedDetail("z".repeat(900), { registry: null }))).toHaveLength(200);
    expect(Array.from(errors.redactedDetail("z".repeat(900), { registry: null, max: 120 }))).toHaveLength(120);
    expect(errors.redactedDetail(`${"A".repeat(119)}${cp(0x1f600)}${"B".repeat(10)}`, { registry: null, max: 120 })).toBe(`${"A".repeat(119)}${cp(0x1f600)}`);
    expect(errors.redactedDetail("", { registry: null })).toBe("");
  });

  it("SECFIX11-fix2 F3: `registry: null` er den eneste veien til ren rensing: ingenting maskeres (heller ikke en registrert verdi i en annen instans), resten virker som før", () => {
    expect(errors.redactedDetail(`fail ${SECRET}`, { registry: null })).toBe(`fail ${SECRET}`);
    expect(errors.redactedDetail(`fail ${splitBy(cp(0x200b))}`, { registry: null })).toBe(`fail ${SECRET}`);
    expect(errors.redactedDetail("x /p/q y\n", { registry: null, scrub: [["/p/q", "<p>"]] })).toBe("x <p> y");
  });

  it("SECFIX11-fix2 F3: `registry` MÅ oppgis - uten nøkkelen, eller med `undefined` (en glemt kobling), kaster redactedDetail en TypeError i stedet for å hoppe stille over redigeringen", () => {
    const hostile = `fail ${SECRET}`;
    for (const options of [undefined, null, {}, { scrub: [] }, { max: 50 }, { registry: undefined }, { registry: undefined, scrub: [["/a/b", "<x>"]], max: 50 }]) {
      expect(() => errors.redactedDetail(hostile, /** @type {never} */ (options)), JSON.stringify(options)).toThrow(TypeError);
      expect(() => errors.redactedDetail(hostile, /** @type {never} */ (options)), JSON.stringify(options)).toThrow(/registry/);
    }
    // en glemt kobling skal aldri bli en klientsynlig feilkode: RunnerError er ikke veien ut (API-et gjør alt annet til internal_error uten detaljer)
    let thrown;
    try {
      errors.redactedDetail("x", /** @type {never} */ ({}));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).not.toBeInstanceOf(RunnerError);
    expect(String(/** @type {Error} */ (thrown).message)).not.toContain(SECRET);
  });

  it("rensingen kommer FØR størrelsesgrensen for redigering (100 000): usynlig fyll eller whitespace kan ikke skyve en hemmelighet over grensen", () => {
    expect(errors.MAX_REDACT_INPUT).toBe(100_000);
    const registry = registryWith(SECRET);
    for (const pad of [cp(0x200b), cp(0xe0041), cp(0x01), cp(0xfeff), " ", "\n"]) {
      const text = `${pad.repeat(errors.MAX_REDACT_INPUT * 3)}${SECRET}`;
      expect(errors.redactedDetail(text, { registry }), hex(pad.codePointAt(0) ?? 0)).toBe("[REDACTED]");
    }
  });

  it("stor, ordinær inndata behandles raskt og gir bare starten (begrenset arbeid): hemmeligheten i starten er maskert", () => {
    const registry = registryWith(SECRET);
    const started = Date.now();
    const out = errors.redactedDetail(`${SECRET} ${"q\n".repeat(500_000)}`, { registry });
    expect(out.startsWith("[REDACTED] q q")).toBe(true);
    expect(Array.from(out)).toHaveLength(200);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("F3: hver detail-vei bruker den felles rekkefølgen (docker, git)", () => {
  const failing = (/** @type {string} */ stderr) => async () => ({ status: 125, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr), timedOut: false, truncated: false, cancelled: false });
  const NAME = `jarvis-job-${"a".repeat(36)}`;
  /** Alle docker-kall som ender i en `detail` (`DockerClient.detail`). */
  const DOCKER_CALLS = /** @type {Array<[string, (d: DockerClient) => Promise<unknown>, string]>} */ ([
    ["version", (d) => d.version(), "docker_unavailable"],
    ["assertNetworkInternal", (d) => d.assertNetworkInternal("jarvis-jobs"), "job_network_missing"],
    ["create", (d) => d.create(["create"], {}), "container_create_failed"],
    ["start", (d) => d.start(NAME), "container_start_failed"],
    ["listJobContainers", (d) => d.listJobContainers(), "docker_unavailable"]
  ]);
  const INVISIBLE_SAMPLE = [cp(0x01), cp(0x200b), cp(0xe0041), cp(0x34f), cp(0xf0000), cp(0xfeff)];

  for (const [name, call, code] of DOCKER_CALLS) {
    it(`docker ${name}: hemmelighet delt av usynlige tegn i stderr er maskert i detail (rød før fiksen: klartekst)`, async () => {
      const registry = registryWith(SECRET);
      for (const ch of INVISIBLE_SAMPLE) {
        const docker = new DockerClient({ exec: failing(`Error: ${splitBy(ch)} avvist`), registry });
        const error = await call(docker).catch((e) => e);
        expect(error, hex(ch.codePointAt(0) ?? 0)).toBeInstanceOf(RunnerError);
        expect(error.code).toBe(code);
        expect(error.detail, hex(ch.codePointAt(0) ?? 0)).toBe("Error: [REDACTED] avvist");
        expect(JSON.stringify(error.detail)).not.toContain(SECRET.slice(0, 8));
      }
    });
  }

  it("docker: interne stier skjules og hemmeligheten maskeres i samme detail; lengden er nøyaktig 200; en hemmelighet over kuttgrensen etterlater ingen prefiks", async () => {
    const registry = registryWith(SECRET);
    const scrub = /** @type {Array<readonly [string, string]>} */ ([["/var/lib/jarvis-job-runner/jobs", "<jobs>"]]);
    const make = (stderr) => new DockerClient({ exec: failing(stderr), registry, scrub });
    const both = await make(`mount /var/lib/jarvis-job-runner/jobs/x/work: ${splitBy(cp(1))}`).create(["create"], {}).catch((e) => e);
    expect(both.detail).toBe("mount <jobs>/x/work: [REDACTED]");
    const long = await make("z".repeat(900)).create(["create"], {}).catch((e) => e);
    expect(Array.from(long.detail)).toHaveLength(200);
    const crossing = await make(`${"A".repeat(190)}${SECRET}`).create(["create"], {}).catch((e) => e);
    expect(crossing.detail).toBe(`${"A".repeat(190)}[REDACTED]`);
    const crossing2 = await make(`${"A".repeat(195)}${SECRET}`).create(["create"], {}).catch((e) => e);
    expect(crossing2.detail).toBe(`${"A".repeat(195)}[REDA`);
    expect(crossing2.detail).not.toContain("fake");
  });

  it("docker: en detail som ikke er avhengig av kilden - stdout og stderr slås sammen og begge renses (hemmelighet delt i stdout)", async () => {
    const registry = registryWith(SECRET);
    const exec = async () => ({ status: 1, signal: null, stdout: Buffer.from(`ut ${splitBy(cp(0x200b))}`), stderr: Buffer.from("feil"), timedOut: false, truncated: false, cancelled: false });
    const error = await new DockerClient({ exec, registry }).create(["create"], {}).catch((e) => e);
    expect(error.detail).toBe("feil ut [REDACTED]");
  });

  const result = (/** @type {number} */ status, /** @type {string} */ stderr) => ({ status, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr), timedOut: false, truncated: false, cancelled: false });
  const gitWith = (/** @type {string} */ stderr, /** @type {SecretRegistry} */ registry, extra = {}) => new HostGit({
    gitBin: "/usr/bin/git", nodePath: process.execPath, helperScript: "/x/helper.mjs", homeDir: tmpdir(), templateDir: tmpdir(),
    remote: { protocol: "https", host: "github.com" }, registry, run: async () => result(128, stderr), ...extra
  });

  it("git mustGit: hemmelighet delt av usynlige tegn i stderr er maskert i detail (rød før fiksen: klartekst)", async () => {
    const registry = registryWith(SECRET);
    for (const ch of INVISIBLE_SAMPLE) {
      const error = await gitWith(`fatal: ${splitBy(ch)} avvist`, registry).mustGit(["x"], {}, "steg_feilet", 422).catch((e) => e);
      expect(error, hex(ch.codePointAt(0) ?? 0)).toBeInstanceOf(RunnerError);
      expect(error.code).toBe("steg_feilet");
      expect(error.detail, hex(ch.codePointAt(0) ?? 0)).toBe("fatal: [REDACTED] avvist");
    }
  });

  it("git assertMemoryLimit (git_memory_limit_unusable) bruker samme vei", async () => {
    const registry = registryWith(SECRET);
    const git = gitWith(`prlimit: ${splitBy(cp(0xe0041))} nektet`, registry, { memoryLimit: { prlimitBin: "/usr/bin/prlimit", bytes: 1 << 30 } });
    const error = await git.assertMemoryLimit().catch((e) => e);
    expect(error.code).toBe("git_memory_limit_unusable");
    expect(error.detail).toBe("prlimit: [REDACTED] nektet");
  });

  it("git: interne stier skjules, kuttet kommer etter redigeringen og detail er nøyaktig 200 tegn", async () => {
    const registry = registryWith(SECRET);
    const scrub = /** @type {Array<readonly [string, string]>} */ ([["/var/lib/jarvis-job-runner/jobs", "<jobs>"]]);
    const run = (stderr) => gitWith(stderr, registry, { scrub }).mustGit(["x"], {}, "steg_feilet", 422).catch((e) => e);
    expect((await run(`fatal: '/var/lib/jarvis-job-runner/jobs/x/private' ${splitBy(cp(2))}`)).detail).toBe("fatal: '<jobs>/x/private' [REDACTED]");
    expect(Array.from((await run("z".repeat(900))).detail)).toHaveLength(200);
    expect((await run(`${"A".repeat(190)}${SECRET}`)).detail).toBe(`${"A".repeat(190)}[REDACTED]`);
    expect((await run(`${"A".repeat(196)}${SECRET}`)).detail).toBe(`${"A".repeat(196)}[RED`);
  });

  it("SECFIX11-fix2 F3: en DockerClient/HostGit bygd uten registry (en glemt kobling) gir en høylytt TypeError ved første feil på HVER vei, aldri en stille detail uten redigering", async () => {
    const docker = new DockerClient({ exec: failing(`Error: ${SECRET} avvist`) });
    for (const [name, call] of DOCKER_CALLS) await expect(call(docker), `docker ${name}`).rejects.toThrow(TypeError);
    await expect(gitWith(`fatal: ${SECRET} avvist`, /** @type {never} */ (undefined)).mustGit(["x"], {}, "steg_feilet", 422)).rejects.toThrow(TypeError);
    // samme med et register: ingen TypeError, og hemmeligheten er maskert (kontroll: probeen er følsom)
    const registry = registryWith(SECRET);
    await expect(new DockerClient({ exec: failing(`Error: ${SECRET} avvist`), registry }).create(["create"], {})).rejects.toMatchObject({ code: "container_create_failed", detail: "Error: [REDACTED] avvist" });
  });
});
