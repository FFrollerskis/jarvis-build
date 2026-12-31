import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadManifest } from "../lib/manifest.mjs";
import { ProposalError, proposalState, renderGateStep, renderProposal } from "../lib/ci-proposal.mjs";
import { PROPOSAL_PATH, REAL_PATH, USAGE, main } from "../lib/propose-cli.mjs";
import { checkWorkflowContract, stepsAgainstReal } from "../lib/workflow.mjs";
import { makeRoot, sink, sub, writeFile } from "./helpers.mjs";

/**
 * WP-OPS2b (B2): generatoren som avleder `ops/ci/ci.yml.proposed` av den ekte `ci.yml`, og kommandolinjen rundt den. Alle skrivinger går til en midlertidig rot; den ekte `.github/` leses bare.
 * Inndataene er FRYSTE: `REAL` er en bokstavelig kopi av `ci.yml` slik den var før WP-OPS2b (fixtures/ci.pre-ops2b.yml) og `PROPOSAL` er det generatoren lager av den med dagens manifest og pinner.
 * Dermed består alt unntatt de to testene som leser den levende repo-filen også etter at eieren har tatt forslaget i bruk (`ADOPTED`: den levende `ci.yml` er ikke lenger fixturen).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const LIVE = read(".github/workflows/ci.yml");
const REAL = read("ops/ci/test/fixtures/ci.pre-ops2b.yml");
const MANIFEST_TEXT = read("config/ci/gates.json");
const PINS_TEXT = read("config/ci/pins.json");
const manifest = loadManifest(join(ROOT, "config/ci/gates.json"));
const pins = JSON.parse(PINS_TEXT);
const PROPOSAL = renderProposal(REAL, manifest, pins);
const clone = (value) => JSON.parse(JSON.stringify(value));
const ADOPTED = LIVE !== REAL;

describe("renderProposal: ci.yml fra før WP-OPS2b + de nye stegene", () => {
  const out = renderProposal(REAL, manifest, pins);

  it("er deterministisk, slutter med nøyaktig én linjeskift og er forskjellig fra inndata", () => {
    expect(renderProposal(REAL, manifest, pins)).toBe(out);
    expect(out).toBe(PROPOSAL);
    expect(out).not.toBe(REAL);
    expect(out.endsWith("\n")).toBe(true);
    expect(out.endsWith("\n\n")).toBe(false);
  });

  it.skipIf(ADOPTED)("den innsjekkede forslagsfila er nøyaktig det generatoren lager av den levende ci.yml (CLI-en uten flagg gir den samme teksten)", () => {
    expect(read("ops/ci/ci.yml.proposed")).toBe(out);
    expect(LIVE).toBe(REAL);
  });

  it("oppfyller kontrakten og avviker fra den ekte filen kun med de nye stegene", () => {
    expect(checkWorkflowContract(out, { manifest, pins })).toEqual([]);
    expect(stepsAgainstReal(REAL, out, manifest)).toEqual([]);
  });

  it("hver kommentar i den ekte filen er bevart i samme rekkefølge, og ingen nye kommentarer legges til", () => {
    const comments = (text) => text.split("\n").filter((l) => l.trim().startsWith("#"));
    const before = comments(REAL);
    const after = comments(out);
    let at = 0;
    const extra = [];
    for (const line of after) {
      if (at < before.length && line === before[at]) at++;
      else extra.push(line);
    }
    expect(at).toBe(before.length);
    expect(extra).toEqual([]);
  });

  it("uten kommentarer foran stegene gir generatoren fortsatt en gyldig fil (innsetting og erstatning på samme linje)", () => {
    const bare = REAL.split("\n").filter((l) => !/^ {6}# /.test(l)).join("\n");
    expect(bare).not.toBe(REAL);
    const text = renderProposal(bare, manifest, pins);
    expect(checkWorkflowContract(text, { manifest, pins })).toEqual([]);
    expect(stepsAgainstReal(bare, text, manifest)).toEqual([]);
  });

  it("legacy-stegene som portene erstatter er borte; installasjonstegene er beholdt", () => {
    for (const legacy of ["run: pnpm check:containment", "run: pnpm lint", "run: pnpm typecheck", "run: pnpm test", "run: pnpm exec vitest", "./gitleaks detect"]) expect(out).not.toContain(legacy);
    expect(out.match(/run: pnpm install --frozen-lockfile$/gm)).toHaveLength(1);
    expect(out.match(/run: pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile$/gm)).toHaveLength(1);
    expect(out).toContain("sudo apt-get update && sudo apt-get install -y age postgresql-client");
  });

  it("byggjobben installerer uten skript og pnpmfile, kjører portene før pnpm -r rebuild og så de øvrige; forsyningsportene står i en egen jobb (node uten cache FØR utsjekkingen, uten pnpm), så testene kjører selv om de er røde", () => {
    const build = out.slice(out.indexOf("  build-test:"), out.indexOf("  windows-git-auth:"));
    const at = (needle) => build.indexOf(needle);
    const gate = "run: node ops/ci/run-gates.mjs --only";
    const order = [
      "- uses: actions/checkout@",
      "- uses: pnpm/action-setup@",
      "cache: pnpm\n",
      "run: pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile\n",
      `${gate} install-scripts\n`,
      `${gate} sbom\n`,
      "run: pnpm -r rebuild\n",
      `${gate} backup-tooling-present\n`,
      `${gate} test\n`
    ].map(at);
    expect(order.every((n) => n > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(build.indexOf(`${gate} `)).toBe(at(`${gate} install-scripts\n`));
    expect(build).not.toMatch(/--only (?:dependency-check|supply-risk)/);
    const supply = out.slice(out.indexOf("  supply-chain:"));
    const inSupply = ["- uses: actions/setup-node@", "- uses: actions/checkout@", `${gate} dependency-check\n`, `${gate} supply-risk\n`].map((n) => supply.indexOf(n));
    expect(inSupply.every((n) => n > 0)).toBe(true);
    expect([...inSupply].sort((a, b) => a - b)).toEqual(inSupply);
    expect(supply).not.toMatch(/pnpm|cache/);
    const gitleaks = out.slice(out.indexOf("  gitleaks:"), out.indexOf("  supply-chain:"));
    expect(gitleaks.indexOf("- uses: actions/setup-node@")).toBeLessThan(gitleaks.indexOf("- uses: actions/checkout@"));
    expect(out.match(/run: pnpm -r rebuild$/gm)).toHaveLength(1);
    expect(out.slice(out.indexOf("  windows-git-auth:"))).toContain("run: pnpm install --frozen-lockfile\n");
    expect(out).not.toContain("ci:gates");
  });

  it("de tre jobbnavnene og runs-on er uendret, og forsyningsjobben er lagt til sist", () => {
    for (const line of ["  build-test:", "  windows-git-auth:", "  gitleaks:", "  supply-chain:", "    runs-on: ubuntu-24.04", "    runs-on: windows-latest"]) expect(out).toContain(`${line}\n`);
    expect(out.indexOf("  supply-chain:")).toBeGreaterThan(out.indexOf("  gitleaks:"));
  });
});

describe("renderProposal: feiler lukket når ci.yml ikke har formen generatoren forstår", () => {
  const manifestWith = (change) => { const m = clone(manifest); change(m); return m; };
  const gateOf = (m, id) => m.gates.find((g) => g.id === id);
  const real = (text) => ({ real: text, manifest, pins });
  // Uten kommentarene foran stegene, og med en port som sier at den erstatter selve installasjonssteget i gitleaks-jobben: generatoren vil da både erstatte installasjonssteget (med den pinnede
  // nedlastingen) og erstatte det med portsteget, to endringer over de samme linjene. Formen er ikke forstått, så den skal feile lukket i stedet for å skrive en ødelagt fil.
  const BARE = REAL.split("\n").filter((l) => !/^ {6}# /.test(l)).join("\n");
  const LEGACY_INSTALL = [
    "curl -sSL -o gitleaks.tar.gz https://github.com/gitleaks/gitleaks/releases/download/v8.24.3/gitleaks_8.24.3_linux_x64.tar.gz",
    "tar -xzf gitleaks.tar.gz gitleaks",
    "chmod +x gitleaks"
  ].join("\n");

  it.each([
    ["en jobb har allerede timeout-minutes", real(sub(REAL, "    runs-on: windows-latest\n", "    runs-on: windows-latest\n    timeout-minutes: 20\n")), /har allerede timeout-minutes/],
    ["et legacy-steg mangler", real(sub(REAL, "      - name: Lint\n        run: pnpm lint\n\n", "")), /fant 3 av 4 legacy-steg/],
    ["legacy-stegene er ikke sammenhengende", real(sub(REAL, "      - name: Typecheck\n", "      - name: Extra\n        run: echo x\n\n      - name: Typecheck\n")), /ikke sammenhengende/],
    ["et erstattet steg har en kommentar foran seg", real(sub(REAL, "      - name: Lint\n", "      # lead-kommentar\n      - name: Lint\n")), /kommentarer foran seg/],
    ["ukjent handling", real(sub(REAL, "actions/setup-node@v4", "actions/cache@v4")), /ingen pinne for actions\/cache/],
    ["uses-linje uten @", real(sub(REAL, "actions/checkout@v4", "actions/checkout", 1)), /ikke en uses-linje/],
    ["utsjekking med persist-credentials: true", real(sub(REAL, "          fetch-depth: 0\n\n      - uses: pnpm", "          fetch-depth: 0\n          persist-credentials: true\n\n      - uses: pnpm")), /persist-credentials/],
    ["en jobb som manifestet ikke kjenner", real(`${REAL}\n  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo hi\n`), /jobben extra finnes ikke i manifestet/],
    ["en jobb mangler i ci.yml", real(REAL.slice(0, REAL.indexOf("  windows-git-auth:")) + REAL.slice(REAL.indexOf("  gitleaks:"))), /windows-git-auth finnes ikke i ci\.yml/],
    ["gitleaks-jobben mangler installasjonssteget", real(sub(REAL, "      - name: Install gitleaks\n", "      - name: Fetch it\n")), /Install gitleaks/],
    ["en jobb uten runs-on", real(sub(REAL, "    runs-on: windows-latest\n", "")), /ingen runs-on/],
    ["tab i filen", real(sub(REAL, "    runs-on: windows-latest", "\truns-on: windows-latest")), /tab/],
    ["en port uten ci-blokk", { real: REAL, manifest: manifestWith((m) => { delete gateOf(m, "backup-tooling-present").ci; }), pins }, /backup-tooling-present: ci\.step_name mangler/],
    ["en port som erstatter et legacy-steg mister ci-blokken (legacy-steget står igjen midt i rekken)", { real: REAL, manifest: manifestWith((m) => { delete gateOf(m, "lint").ci; }), pins }, /ikke sammenhengende/],
    ["et portnavn med kolon (trenger anførselstegn)", { real: REAL, manifest: manifestWith((m) => { gateOf(m, "lint").ci.step_name = "Lint: alt"; }), pins }, /trenger anførselstegn/],
    ["et portnavn som starter med #", { real: REAL, manifest: manifestWith((m) => { gateOf(m, "lint").ci.step_name = "#Lint"; }), pins }, /trenger anførselstegn/],
    ["en port-id som ikke er et gyldig portkall", { real: REAL, manifest: manifestWith((m) => { gateOf(m, "lint").id = "Lint"; }), pins }, /ugyldig id/],
    ["en pinne mangler for en handling i bruk", { real: REAL, manifest, pins: (() => { const p = clone(pins); delete p.actions["actions/checkout"]; return p; })() }, /ingen pinne for actions\/checkout/],
    ["manifestet har en jobb som ikke finnes i ci.yml", { real: REAL, manifest: manifestWith((m) => { m.jobs.extra = { timeout_minutes: 5 }; }), pins }, /manifestets jobb extra finnes ikke i ci\.yml/],
    ["en jobb med porter mister `replaces`", { real: REAL, manifest: manifestWith((m) => { delete gateOf(m, "windows-git-auth").ci.replaces; }), pins }, /ingen legacy-steg å erstatte/],
    ["overlappende endringer: en port erstatter installasjonssteget som generatoren selv skriver om", { real: BARE, manifest: manifestWith((m) => { gateOf(m, "gitleaks").ci.replaces = LEGACY_INSTALL; }), pins }, /overlappende endringer/],
    ["ci.yml har allerede en jobb med forsyningsjobbens navn (generatoren lager den)", real(`${REAL}\n  supply-chain:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo hi\n`), /supply-chain finnes allerede i ci\.yml/],
    ["første steg i gitleaks-jobben er ikke utsjekkingen (node-oppsettet settes rett før den)", real(sub(REAL, "      contents: read\n    steps:\n", "      contents: read\n    steps:\n      - name: Pre\n        run: echo x\n\n")), /gitleaks: første steg må være actions\/checkout/],
    ["forsyningsporten står ikke først av portene i jobben",{ real: REAL, manifest: manifestWith((m) => { m.gates.push(...m.gates.splice(m.gates.findIndex((g) => g.id === "dependency-check"), 1)); }), pins }, /må stå først/],
    ["en port før rebuild står ikke først i byggjobben", { real: REAL, manifest: manifestWith((m) => { m.gates.push(...m.gates.splice(m.gates.findIndex((g) => g.id === "sbom"), 1)); }), pins }, /må stå først i jobben build-test/],
    ["en port før rebuild i en annen jobb enn porten for installasjonsskript", { real: REAL, manifest: manifestWith((m) => { gateOf(m, "sbom").job = "gitleaks"; }), pins }, /sbom hører hjemme i jobben med install-scripts/],
    ["forsyningsportene i samme jobb som installasjonen", { real: REAL, manifest: manifestWith((m) => { for (const id of ["dependency-check", "supply-risk"]) gateOf(m, id).job = "build-test"; delete m.jobs["supply-chain"]; }), pins }, /må ligge i en egen jobb/],
    ["risikoporten i byggjobben mens forsyningsporten har egen jobb", { real: REAL, manifest: manifestWith((m) => { gateOf(m, "supply-risk").job = "build-test"; }), pins }, /supply-risk hører hjemme i jobben med dependency-check/],
    ["en annen port i forsyningsjobben", { real: REAL, manifest: manifestWith((m) => { gateOf(m, "lint").job = "supply-chain"; delete gateOf(m, "lint").ci.replaces; }), pins }, /jobben supply-chain tar bare portene dependency-check, supply-risk/],
    ["en forsyningsjobb uten fast runs-on i kontrakten", { real: REAL, manifest: manifestWith((m) => { m.jobs.checks = m.jobs["supply-chain"]; delete m.jobs["supply-chain"]; for (const id of ["dependency-check", "supply-risk"]) gateOf(m, id).job = "checks"; }), pins }, /ingen runs-on i kontrakten for jobben checks/],
    ["manifestet har ingen port for installasjonsskript", { real: REAL, manifest: manifestWith((m) => { m.gates.splice(m.gates.findIndex((g) => g.id === "install-scripts"), 1); }), pins }, /ingen jobb med porten install-scripts/],
    ["manifestet har ingen forsyningsport i en jobb", { real: REAL, manifest: manifestWith((m) => { gateOf(m, "dependency-check").job = null; delete gateOf(m, "dependency-check").ci; }), pins }, /ingen jobb med porten dependency-check/],
    ["installasjonssteget i byggjobben mangler", real(sub(REAL, "        run: pnpm install --frozen-lockfile\n", "        run: pnpm install --prod\n")), /forventet ett installasjonssteg/],
    ["to installasjonssteg i byggjobben", real(sub(REAL, "      - name: Install\n        run: pnpm install --frozen-lockfile\n", "      - name: Install\n        run: pnpm install --frozen-lockfile\n\n      - name: Install again\n        run: pnpm install --frozen-lockfile\n")), /forventet ett installasjonssteg/],
    ["installasjonssteget står etter portene", real(sub(sub(REAL, "      - name: Install\n        run: pnpm install --frozen-lockfile\n\n", ""), "      - name: Test\n        run: pnpm test\n", "      - name: Test\n        run: pnpm test\n\n      - name: Install\n        run: pnpm install --frozen-lockfile\n")), /forventet ett installasjonssteg/],
    ["installasjonssteget er en run-blokk", real(sub(REAL, "        run: pnpm install --frozen-lockfile\n", "        run: |\n          pnpm install --frozen-lockfile\n")), /forventet ett installasjonssteg/]
  ])("%s", (_name, input, pattern) => {
    expect(() => renderProposal(input.real, input.manifest, input.pins)).toThrow(ProposalError);
    expect(() => renderProposal(input.real, input.manifest, input.pins)).toThrow(pattern);
  });

  it("forslaget er ikke input: å regenerere av en ci.yml som allerede er forslaget gir en forklarende feil, aldri en dobbel omskriving", () => {
    expect(() => renderProposal(PROPOSAL, manifest, pins)).toThrow(/allerede timeout-minutes/);
  });
});

describe("renderProposal: alt kommer fra manifestet og pinnene", () => {
  const swap = (m, a, b) => {
    const ia = m.gates.findIndex((g) => g.id === a);
    const ib = m.gates.findIndex((g) => g.id === b);
    [m.gates[ia], m.gates[ib]] = [m.gates[ib], m.gates[ia]];
  };

  it("rekkefølgen på portsteg følger manifestet (og kontrakten godtar nøyaktig den rekkefølgen)", () => {
    const m = clone(manifest);
    swap(m, "lint", "typecheck");
    const out = renderProposal(REAL, m, pins);
    expect(out.indexOf("--only typecheck\n")).toBeLessThan(out.indexOf("--only lint\n"));
    expect(checkWorkflowContract(out, { manifest: m, pins })).toEqual([]);
    expect(checkWorkflowContract(out, { manifest, pins })).toContain("gate_order:build-test");
  });

  it("portnavn, timeout og pinner kommer fra manifestet og pins.json (en endring gir en annen fil, og den gamle fila er ikke lenger `current`)", () => {
    const m = clone(manifest);
    m.gates.find((g) => g.id === "lint").ci.step_name = "Statisk analyse";
    m.jobs["build-test"].timeout_minutes = 140;
    const p = clone(pins);
    p.actions["actions/setup-node"] = { sha: "c".repeat(40), version: "v9.9.9" };
    const out = renderProposal(REAL, m, p);
    expect(out).toContain("      - name: Statisk analyse\n");
    expect(out).toContain("    timeout-minutes: 140\n");
    expect(out).toContain(`actions/setup-node@${"c".repeat(40)} # v9.9.9`);
    expect(checkWorkflowContract(out, { manifest: m, pins: p })).toEqual([]);
    expect(proposalState(REAL, PROPOSAL, m, pins)).toBe("stale");
    expect(proposalState(REAL, PROPOSAL, manifest, p)).toBe("stale");
  });

  it("renderGateStep: en vanlig port er to linjer, dependency-check har if og env i samme rekkefølge som kontrakten krever", () => {
    expect(renderGateStep(manifest.gates.find((g) => g.id === "lint"))).toEqual(["      - name: Lint", "        run: node ops/ci/run-gates.mjs --only lint"]);
    expect(renderGateStep(manifest.gates.find((g) => g.id === "dependency-check"))).toEqual([
      "      - name: Dependency check (EV-7)",
      "        if: github.event_name == 'pull_request'",
      "        env:",
      "          JARVIS_CI_BASE_REF: refs/remotes/origin/${{ github.base_ref }}",
      "        run: node ops/ci/run-gates.mjs --only dependency-check"
    ]);
  });
});

describe("proposalState", () => {
  it("adopted: den ekte filen ER forslaget", () => {
    expect(proposalState(PROPOSAL, PROPOSAL, manifest, pins)).toBe("adopted");
  });

  it("current: forslaget er avledet av den ekte filen slik den er nå", () => {
    expect(proposalState(REAL, PROPOSAL, manifest, pins)).toBe("current");
  });

  it("stale: forslaget er endret for hånd, eller den ekte filen er endret etter at forslaget ble laget", () => {
    expect(proposalState(REAL, `${PROPOSAL}# håndskrevet\n`, manifest, pins)).toBe("stale");
    const bt = manifest.jobs["build-test"].timeout_minutes;
    expect(proposalState(REAL, sub(PROPOSAL, `timeout-minutes: ${bt}`, `timeout-minutes: ${bt - 1}`), manifest, pins)).toBe("stale");
    expect(proposalState(`${REAL}# ny kommentar i ci.yml\n`, PROPOSAL, manifest, pins)).toBe("stale");
    expect(proposalState(sub(REAL, "      - name: Install\n", "      - name: Setup\n"), PROPOSAL, manifest, pins)).toBe("stale");
  });

  it("en ci.yml generatoren ikke forstår er et unntak (ProposalError), ikke et stille «stale»", () => {
    expect(() => proposalState(sub(REAL, "      - name: Lint\n        run: pnpm lint\n\n", ""), PROPOSAL, manifest, pins)).toThrow(ProposalError);
  });
});

describe("propose-ci (kommandolinje mot en midlertidig rot)", () => {
  function seed({ real = REAL, proposal = PROPOSAL, manifestText = MANIFEST_TEXT, pinsText = PINS_TEXT } = {}) {
    const root = makeRoot("ci-propose-");
    writeFile(root, REAL_PATH, real);
    if (manifestText !== null) writeFile(root, "config/ci/gates.json", manifestText);
    if (pinsText !== null) writeFile(root, "config/ci/pins.json", pinsText);
    if (proposal !== null) writeFile(root, PROPOSAL_PATH, proposal);
    return root;
  }
  const run = (argv, root) => {
    const stdout = sink();
    const stderr = sink();
    const code = main(argv, { root, stdout, stderr });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  const tree = (root, dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(root, `${dir}/${e.name}`) : [`${dir}/${e.name}`]));

  describe("når ci.yml er dagens fil (den frosne fixturen)", () => {
    it("--check: current → exit 0", () => {
      const r = run(["--check"], seed());
      expect(r).toEqual({ code: 0, out: "propose-ci: current\n", err: "" });
    });

    it("--check: foreldet forslag → exit 1 med forklaring", () => {
      const r = run(["--check"], seed({ proposal: `${PROPOSAL}# endret\n` }));
      expect(r.code).toBe(1);
      expect(r.out).toBe("propose-ci: stale\n");
      expect(r.err).toContain("kjør med --write");
    });

    it("--check: forslaget mangler → exit 1", () => {
      const r = run(["--check"], seed({ proposal: null }));
      expect(r.code).toBe(1);
      expect(r.err).toContain("ci.yml.proposed finnes ikke");
    });

    it("uten flagg: forslaget til stdout, ingenting skrives", () => {
      const root = seed({ proposal: null });
      const r = run([], root);
      expect(r.code).toBe(0);
      expect(r.out).toBe(PROPOSAL);
      expect(existsSync(join(root, PROPOSAL_PATH))).toBe(false);
    });

    it("--write: skriver kun ops/ci/ci.yml.proposed; den ekte ci.yml og resten av .github/ er byte-for-byte uendret", () => {
      const root = seed({ proposal: null });
      const r = run(["--write"], root);
      expect(r.code).toBe(0);
      expect(r.out).toContain("ci.yml er uendret");
      expect(readFileSync(join(root, PROPOSAL_PATH), "utf8")).toBe(PROPOSAL);
      expect(readFileSync(join(root, REAL_PATH), "utf8")).toBe(REAL);
      expect(tree(root, ".github")).toEqual([REAL_PATH]);
      expect(run(["--check"], root).out).toBe("propose-ci: current\n");
    });

    it("--write overskriver et foreldet forslag", () => {
      const root = seed({ proposal: "gammelt\n" });
      expect(run(["--write"], root).code).toBe(0);
      expect(readFileSync(join(root, PROPOSAL_PATH), "utf8")).toBe(PROPOSAL);
    });

    it("ci.yml med en form generatoren ikke forstår → exit 2, og ingenting skrives", () => {
      const root = seed({ real: sub(REAL, "      - name: Lint\n        run: pnpm lint\n\n", ""), proposal: null });
      const r = run(["--write"], root);
      expect(r.code).toBe(2);
      expect(r.err).toContain("propose-ci:");
      expect(r.err).toContain("legacy-steg");
      expect(existsSync(join(root, PROPOSAL_PATH))).toBe(false);
    });
  });

  it("--check: ci.yml ER allerede forslaget → adopted, exit 0", () => {
    const r = run(["--check"], seed({ real: PROPOSAL, proposal: PROPOSAL }));
    expect(r).toEqual({ code: 0, out: "propose-ci: adopted\n", err: "" });
  });

  it("--help skriver bruksteksten og gir exit 0", () => {
    const r = run(["--help"], seed());
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${USAGE}\n`);
    expect(USAGE).toContain("rører aldri .github/");
  });

  it.each([
    [["--bogus"], /ukjent argument/],
    [["--write", "--check"], /kan ikke kombineres/],
    [["--help", "--write"], /kan ikke kombineres/],
    [["write"], /ukjent argument/]
  ])("%j → exit 2", (argv, pattern) => {
    const root = seed({ proposal: null });
    const r = run(argv, root);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(pattern);
    expect(r.out).toBe("");
    expect(existsSync(join(root, PROPOSAL_PATH))).toBe(false);
  });

  it.each([
    ["manifestet mangler", { manifestText: null }],
    ["pins.json mangler", { pinsText: null }],
    ["manifestet er ikke JSON", { manifestText: "{ikke json" }],
    ["pins.json er ikke JSON", { pinsText: "{ikke json" }]
  ])("%s → exit 2 med en melding, aldri en stakksporing", (_name, over) => {
    const r = run(["--check"], seed(over));
    expect(r.code).toBe(2);
    expect(r.err.startsWith("propose-ci: ")).toBe(true);
    expect(r.err).not.toContain("    at ");
  });

  it.skipIf(ADOPTED)("den ekte kommandolinjen: --check mot repoet er `current` (aldri foreldet)", () => {
    const check = spawnSync(process.execPath, [join(ROOT, "ops/ci/propose-ci.mjs"), "--check"], { cwd: ROOT, encoding: "utf8" });
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toBe("propose-ci: current\n");
  });

  it("den ekte kommandolinjen: --help virker og et ukjent flagg er en bruksfeil", () => {
    const node = process.execPath;
    const help = spawnSync(node, [join(ROOT, "ops/ci/propose-ci.mjs"), "--help"], { cwd: ROOT, encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Bruk: node ops/ci/propose-ci.mjs");
    const bad = spawnSync(node, [join(ROOT, "ops/ci/propose-ci.mjs"), "--bogus"], { cwd: ROOT, encoding: "utf8" });
    expect(bad.status).toBe(2);
  });

  it.skipIf(ADOPTED)("den ekte kommandolinjen uten flagg skriver nøyaktig den innsjekkede fila til stdout", () => {
    const r = spawnSync(process.execPath, [join(ROOT, "ops/ci/propose-ci.mjs")], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(PROPOSAL);
  });
});
