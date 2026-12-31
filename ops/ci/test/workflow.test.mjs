import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderProposal } from "../lib/ci-proposal.mjs";
import { loadManifest } from "../lib/manifest.mjs";
import { EXPECTED_CONCURRENCY, EXPECTED_ON, EXPECTED_RUNS_ON, GATE_CALL, WorkflowParseError, gateRunLine, gitleaksInstallRun, parseWorkflow } from "../lib/workflow.mjs";

/**
 * WP-OPS2b (B3): enhetstester for den linjebaserte arbeidsflyt-leseren. Kontraktvaktene bygger på den, så den må feile lukket (kaste) på alt den ikke forstår.
 * Inndataene er FRYSTE: `REAL` er en bokstavelig kopi av `ci.yml` slik den var før WP-OPS2b (fixtures/ci.pre-ops2b.yml) og `PROPOSAL` er det generatoren lager av den med dagens manifest og
 * pinner. Testene leser dermed ikke den levende `.github/workflows/ci.yml`, og består også etter at eieren har tatt forslaget i bruk (da er den levende filen en annen).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const pins = JSON.parse(read("config/ci/pins.json"));
const manifest = loadManifest(join(ROOT, "config/ci/gates.json"));
const REAL = read("ops/ci/test/fixtures/ci.pre-ops2b.yml");
const PROPOSAL = renderProposal(REAL, manifest, pins);

const mini = (stepLines, extraJobLines = []) => ["name: CI", "", "on:", "  push:", "", "jobs:", "  a:", "    runs-on: ubuntu-24.04", ...extraJobLines, "    steps:", ...stepLines, ""].join("\n");

describe("parseWorkflow: den ekte filen og forslaget", () => {
  const real = parseWorkflow(REAL);
  const proposal = parseWorkflow(PROPOSAL);

  it("toppnivånøklene er de samme og i samme rekkefølge", () => {
    expect(real.top.map((t) => t.key)).toEqual(["name", "on", "concurrency", "permissions", "jobs"]);
    expect(proposal.top.map((t) => t.key)).toEqual(["name", "on", "concurrency", "permissions", "jobs"]);
    expect(real.top.find((t) => t.key === "on").body).toEqual(EXPECTED_ON);
    expect(real.top.find((t) => t.key === "concurrency").body).toEqual(EXPECTED_CONCURRENCY);
    expect(real.top.find((t) => t.key === "permissions").body).toEqual(["  contents: read"]);
    expect(real.top.find((t) => t.key === "name").inline).toBe("CI");
  });

  it("jobbene (ekte fil tre, forslag i tillegg forsyningsjobben), runs-on og timeout-minutes (ekte fil uten, forslag med verdiene fra manifestet)", () => {
    expect(real.jobs.map((j) => j.id)).toEqual(["build-test", "windows-git-auth", "gitleaks"]);
    expect(real.jobs.map((j) => j.runsOn)).toEqual(real.jobs.map((j) => EXPECTED_RUNS_ON[j.id]));
    expect(proposal.jobs.map((j) => j.runsOn)).toEqual(Object.values(EXPECTED_RUNS_ON));
    expect(real.jobs.map((j) => j.timeoutRaw)).toEqual([null, null, null]);
    expect(proposal.jobs.map((j) => j.id)).toEqual(Object.keys(manifest.jobs));
    expect(proposal.jobs.map((j) => j.timeoutRaw)).toEqual(Object.values(manifest.jobs).map((j) => String(j.timeout_minutes)));
    expect(real.jobs[2].permissions).toEqual(["      contents: read"]);
    expect(real.jobs[0].permissions).toBeNull();
  });

  it("antall steg per jobb", () => {
    expect(real.jobs.map((j) => j.steps.length)).toEqual([9, 5, 3]);
    expect(proposal.jobs.map((j) => j.steps.length)).toEqual([15, 5, 4, 4]);
  });

  it("uses/with/ref/kommentar: den ekte filen bruker flytende @v4, forslaget commit-pinner med versjonskommentar", () => {
    const a = real.jobs[0].steps[0];
    expect(a.uses).toEqual({ action: "actions/checkout", ref: "v4", comment: null });
    expect(a.with).toEqual({ "fetch-depth": "0" });
    const b = proposal.jobs[0].steps[0];
    expect(b.uses).toEqual({ action: "actions/checkout", ref: pins.actions["actions/checkout"].sha, comment: pins.actions["actions/checkout"].version });
    expect(b.with).toEqual({ "fetch-depth": "0", "persist-credentials": "false" });
    expect(b.withLast).toBeGreaterThan(b.withLine);
    expect(b.keys).toEqual(["uses", "with"]);
    expect(proposal.lines[b.withLast]).toBe("          persist-credentials: false");
  });

  it("en kommentar inni with: avbryter ikke tabellen", () => {
    const b = proposal.jobs[0].steps[0];
    expect(proposal.lines[b.withLine + 1].trim().startsWith("# WP-MC6a")).toBe(true);
    expect(Object.keys(b.with)).toEqual(["fetch-depth", "persist-credentials"]);
  });

  it("if/env/run på dependency-check-steget", () => {
    const dep = proposal.jobs.find((j) => j.id === "supply-chain").steps.find((s) => s.name === "Dependency check (EV-7)");
    expect(dep.ifExpr).toBe("github.event_name == 'pull_request'");
    expect(dep.env).toEqual({ JARVIS_CI_BASE_REF: "refs/remotes/origin/${{ github.base_ref }}" });
    expect(dep.run).toBe("node ops/ci/run-gates.mjs --only dependency-check");
    expect(dep.runBlock).toBe(false);
    expect(dep.keys).toEqual(["name", "if", "env", "run"]);
    expect(proposal.lines[dep.ifLine]).toContain("if:");
    expect(proposal.lines[dep.envLines.JARVIS_CI_BASE_REF]).toContain("JARVIS_CI_BASE_REF");
  });

  it("run: | gir innholdet uten innrykk (gitleaks-nedlastingen er nøyaktig det generatoren lager)", () => {
    const step = proposal.jobs[2].steps.find((s) => s.name === "Install gitleaks");
    expect(step.runBlock).toBe(true);
    expect(step.run).toBe(gitleaksInstallRun(pins));
    expect(step.run.split("\n")).toHaveLength(8);
  });

  it("kommentarlinjer rett foran et steg hører til steget (leadStart), også i den ekte filen", () => {
    const backup = real.jobs[0].steps.find((s) => s.name === "Install backup tooling (age + PostgreSQL client)");
    expect(real.lines[backup.leadStart].trim().startsWith("# Remediering del 1")).toBe(true);
    expect(backup.leadStart).toBe(backup.start - 2);
    expect(real.jobs[0].steps[0].leadStart).toBe(real.jobs[0].steps[0].start);
    const gl = real.jobs[2].steps.find((s) => s.name === "Install gitleaks");
    expect(real.lines[gl.leadStart].trim().startsWith("# `gitleaks/gitleaks-action@v2`")).toBe(true);
    expect(gl.start - gl.leadStart).toBe(7);
    const checkout = real.jobs[2].steps[0];
    expect(checkout.end).toBeLessThanOrEqual(gl.leadStart);
  });

  it("stegenes linjeområder overlapper ikke og ligger i stigende rekkefølge", () => {
    for (const doc of [real, proposal]) {
      for (const job of doc.jobs) {
        job.steps.forEach((s, k) => {
          expect(s.start).toBeGreaterThanOrEqual(s.leadStart);
          expect(s.end).toBeGreaterThan(s.start);
          if (k > 0) expect(s.leadStart).toBeGreaterThanOrEqual(job.steps[k - 1].end);
        });
      }
    }
  });

  it("den ekte filens legacy-kommandoer er lest ordrett", () => {
    const runs = real.jobs.flatMap((j) => j.steps.map((s) => s.run).filter((r) => r !== null && !r.includes("\n")));
    expect(runs).toEqual(expect.arrayContaining(["pnpm check:containment", "pnpm lint", "pnpm typecheck", "pnpm test", "pnpm install --frozen-lockfile"]));
    expect(runs).toContain("pnpm exec vitest run modules/tasks/test/git-auth.test.ts modules/tasks/test/git-credential-isolation.test.ts");
    expect(runs).toContain("./gitleaks detect --source . --no-banner -v");
  });
});

describe("parseWorkflow: små former", () => {
  it("anførte verdier (name, runs-on, run) mister anførselstegnene", () => {
    const doc = parseWorkflow(mini(['      - name: "Quoted step"', "        run: 'pnpm lint'"]).replace("ubuntu-24.04", '"ubuntu-24.04"'));
    expect(doc.jobs[0].runsOn).toBe("ubuntu-24.04");
    expect(doc.jobs[0].steps[0].name).toBe("Quoted step");
    expect(doc.jobs[0].steps[0].run).toBe("pnpm lint");
  });

  it.each([["|"], ["|-"], ["|+"]])("run: %s leses som blokk, tomme linjer inni beholdes og tomme linjer til slutt fjernes", (indicator) => {
    const doc = parseWorkflow(mini([`      - run: ${indicator}`.replace("- run", "- name: B\n        run"), "          echo one", "", "          echo two", "", ""]));
    const step = doc.jobs[0].steps[0];
    expect(step.run).toBe("echo one\n\necho two");
    expect(step.runBlock).toBe(true);
  });

  it("uses uten @ eller med docker:// gir ref null og blir aldri en pinnet handling", () => {
    const doc = parseWorkflow(mini(["      - uses: ./.github/actions/x", "", "      - uses: docker://alpine:3.20", "", "      - uses: a/b@abc # v1"]));
    const [local, docker, third] = doc.jobs[0].steps.map((s) => s.uses);
    expect(local).toEqual({ action: "./.github/actions/x", ref: null, comment: null });
    expect(docker.ref).toBeNull();
    expect(third).toEqual({ action: "a/b", ref: "abc", comment: "v1" });
  });

  it("with-tabell: en kommentar på lavere innrykk avslutter tabellen", () => {
    const doc = parseWorkflow(mini(["      - uses: a/b@abc # v1", "        with:", "          x: 1", "        # kommentar på steg-nivå", "        if: true"]));
    const step = doc.jobs[0].steps[0];
    expect(step.with).toEqual({ x: "1" });
    expect(step.ifExpr).toBe("true");
    expect(step.keys).toEqual(["uses", "with", "if"]);
  });

  it("with:/env: med en kommentar på samme linje leses som blokk (verdiene må stå på linjene under)", () => {
    const step = parseWorkflow(mini(["      - uses: a/b@abc # v1", "        with: # kommentar", "          x: 1", "        env: #", "          Y: 2"])).jobs[0].steps[0];
    expect(step.with).toEqual({ x: "1" });
    expect(step.env).toEqual({ Y: "2" });
  });

  it("tomme jobber/steg og tom fil gir tomme lister (kontrakten melder dem som manglende, leseren kaster ikke)", () => {
    expect(parseWorkflow("").jobs).toEqual([]);
    expect(parseWorkflow("name: CI\n").jobs).toEqual([]);
    expect(parseWorkflow(mini([])).jobs[0].steps).toEqual([]);
  });

  it("jobblinjer med samme nøkkel to ganger registreres to ganger (kontrakten melder job_key_duplicate)", () => {
    const doc = parseWorkflow(mini(["      - run: echo"], ["    timeout-minutes: 5", "    timeout-minutes: 6"]));
    expect(doc.jobs[0].keys.filter((k) => k === "timeout-minutes")).toHaveLength(2);
  });
});

describe("parseWorkflow: feiler lukket på alt utenfor den støttede formen", () => {
  const bad = (text) => () => parseWorkflow(text);

  it.each([
    ["tab-tegn", mini(["      - run: echo"]).replace("    runs-on", "\truns-on"), /tab/],
    ["CRLF", mini(["      - run: echo"]).replace(/\n/g, "\r\n"), /CR/],
    ["samme toppnøkkel to ganger", `${mini(["      - run: echo"])}name: CI2\n`, /to ganger/],
    ["innrykk før første nøkkel", "  x: 1\nname: CI\n", /innrykk før første nøkkel/],
    ["ugyldig toppnivålinje", "name CI\n", /ugyldig toppnivålinje/],
    ["ugyldig jobblinje", "jobs:\n  - a\n", /ugyldig jobblinje/],
    ["linje før første jobb", "jobs:\n    runs-on: x\n", /før første jobb/],
    ["ugyldig jobbnøkkel", mini(["      - run: echo"], ["    - not-a-key"]), /ugyldig jobbnøkkel/],
    ["uventet innrykk i jobb", mini(["      - run: echo"], ["  stray: 1"]), /uventet innrykk|ugyldig jobblinje/],
    ["uventet linje blant stegene", mini(["      stray: 1"]), /uventet linje blant stegene/],
    ["uventet steg-linje", mini(["      - name: x", "        run echo"]), /uventet steg-linje/],
    ["uventet with-linje", mini(["      - uses: a/b@abc # v1", "        with:", "          - a"]), /uventet with-linje/],
    ["uventet env-linje", mini(["      - run: echo", "        env:", "          bad line"]), /uventet env-linje/],
    ["with: {flyt} på samme linje", mini(["      - uses: a/b@abc # v1", "        with: {run_install: true}"]), /with må stå som blokk/],
    ["env: {flyt} på samme linje", mini(["      - run: echo", "        env: {BASH_ENV: ./x.sh}"]), /env må stå som blokk/],
    ["with: {flyt} med blokklinjer under (hele verdien må uansett stå som blokk)", mini(["      - uses: a/b@abc # v1", "        with: {", "          x: 1}"]), /with må stå som blokk/],
    ["with: *alias", mini(["      - uses: a/b@abc # v1", "        with: *x"]), /with må stå som blokk/],
    ["env: &anker", mini(["      - run: echo", "        env: &a", "          X: 1"]), /env må stå som blokk/],
    ["with: | (blokktekst)", mini(["      - uses: a/b@abc # v1", "        with: |", "          x: 1"]), /with må stå som blokk/],
    ["run: > (brettet blokk)", mini(["      - run: >", "          echo one"]), /run-formen støttes ikke/],
    ["run: uten verdi", mini(["      - run:", "          echo one"]), /run-formen støttes ikke/],
    // `trim()` regner disse som blanke, YAML gjør det ikke: en «kommentar» med et slikt tegn foran er for GitHub en fortsettelse av forrige verdi.
    ["hardt mellomrom (U+00A0)", mini(["      - run: echo", "          \u00a0# x"]), /linje 11: blanktegnet U\+00A0/],
    ["ideografisk mellomrom (U+3000)", mini(["      - run: echo", "          \u3000x"]), /blanktegnet U\+3000/],
    ["em-mellomrom (U+2003)", mini(["      - run: echo\u2003"]), /blanktegnet U\+2003/],
    ["byte-rekkefølgemerke (U+FEFF) midt i filen", mini(["      - run: echo\ufeff"]), /blanktegnet U\+FEFF/],
    ["vertikal tabulator", mini(["      - run: echo\u000b"]), /blanktegnet U\+000B/],
    ["sidebytte (form feed)", mini(["      - run: echo\u000c"]), /blanktegnet U\+000C/]
  ])("%s", (_name, text, pattern) => {
    expect(bad(text)).toThrow(WorkflowParseError);
    expect(bad(text)).toThrow(pattern);
  });

  it("ikke-tekst kaster", () => {
    expect(() => parseWorkflow(undefined)).toThrow(WorkflowParseError);
    expect(() => parseWorkflow(Buffer.from("name: CI"))).toThrow(WorkflowParseError);
  });
});

describe("konstanter og hjelpere", () => {
  it("GATE_CALL godtar kun `node ops/ci/run-gates.mjs --only <id>` uten noe mer (aldri gjennom pnpm)", () => {
    const call = "node ops/ci/run-gates.mjs --only";
    expect(GATE_CALL.exec(`${call} lint`)?.[1]).toBe("lint");
    expect(GATE_CALL.exec(`${call} windows-git-auth`)?.[1]).toBe("windows-git-auth");
    for (const text of [
      `${call} lint `, `${call} lint --json`, call, `${call} Lint`, `${call} 1lint`, "node ops/ci/run-gates.mjs", "node  ops/ci/run-gates.mjs --only lint", "node ops/ci/run-gatesXmjs --only lint", "node ./ops/ci/run-gates.mjs --only lint",
      "node --require ./x.cjs ops/ci/run-gates.mjs --only lint", "pnpm ci:gates --only lint", `pnpm exec ${call} lint`, `npx ${call} lint`, `${call} lint; echo x`, `${call} lint\npnpm lint`
    ]) {
      expect(GATE_CALL.test(text), text).toBe(false);
    }
  });

  it("gateRunLine og GATE_CALL er hverandres motstykke for alle portene i manifestet", () => {
    for (const g of manifest.gates) expect(GATE_CALL.exec(gateRunLine(g.id))?.[1], g.id).toBe(g.id);
  });

  it("de forventede verdiene er frosset (en test kan ikke ved et uhell endre kontrakten)", () => {
    expect(Object.isFrozen(EXPECTED_ON)).toBe(true);
    expect(Object.isFrozen(EXPECTED_CONCURRENCY)).toBe(true);
    expect(Object.isFrozen(EXPECTED_RUNS_ON)).toBe(true);
    expect(Object.keys(EXPECTED_RUNS_ON)).toEqual(Object.keys(manifest.jobs));
  });

  it("gitleaksInstallRun: sjekksummen kontrolleres etter nedlastingen og FØR utpakkingen, og binæren havner utenfor arbeidskatalogen", () => {
    const text = gitleaksInstallRun(pins);
    const at = (needle) => text.indexOf(needle);
    expect(at("curl -fsSL")).toBeGreaterThanOrEqual(0);
    expect(at("sha256sum -c -")).toBeGreaterThan(at("curl -fsSL"));
    expect(at("tar -xzf")).toBeGreaterThan(at("sha256sum -c -"));
    expect(text).toContain(pins.tools.gitleaks.sha256);
    expect(text).toContain(pins.tools.gitleaks.url);
    expect(text).toContain('"$RUNNER_TEMP/bin"');
    expect(text).not.toMatch(/\|\s*(?:sudo\s+)?(?:sh|bash)\b/);
    expect(text).not.toContain("${{");
  });
});
