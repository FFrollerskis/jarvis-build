import { EXPECTED_RUNS_ON, GATE_CALL, INSTALL_GATE_ID, PNPM_INSTALL_RUN, PRE_REBUILD_GATE_IDS, REBUILD_RUN, SCRIPT_FREE_INSTALL_RUN, SUPPLY_GATE_ID, SUPPLY_JOB_GATE_IDS, WorkflowParseError, gateRunLine, gitleaksInstallRun, parseWorkflow } from "./workflow.mjs";

/**
 * WP-OPS2b (B2): genererer `ops/ci/ci.yml.proposed` av den EKTE `.github/workflows/ci.yml` (som aldri røres: den er en beskyttet sti og Actions er av, D-407/JARVIS-144). Forslaget er dagens fil pluss:
 * `timeout-minutes` på hver jobb (fra manifestet), hver `uses:` pinnet til commit med versjonskommentar (fra `config/ci/pins.json`), `persist-credentials: false` på hver utsjekking, hvert legacy-steg som en port
 * erstatter (`ci.replaces`) byttet mot portstegene `node ops/ci/run-gates.mjs --only <id>` i manifestets rekkefølge, og i gitleaks-jobben et `setup-node` (kjøreren trenger det; ingen pnpm) og en nedlasting som verifiseres med `sha256sum -c`.
 * Forsyningsportene (`SUPPLY_JOB_GATE_IDS`) står i en egen jobb som generatoren lager og legger til sist: `setup-node` uten cache FØR utsjekkingen (det kjører da aldri i PR-ens arbeidstre; dets indre oppførsel er NOT VERIFIED),
 * utsjekking og portene, uten pnpm og uten installasjon (portene har ingen avhengigheter; pnpm laster PR-ens `.pnpmfile.cjs`/`.npmrc` ved hver kommando og legger `node_modules/.bin` først i PATH). Gitleaks-jobben får samme
 * node-oppsett. I byggjobben (den med `install-scripts`) installeres det uten skript og pnpmfile; så portene i `PRE_REBUILD_GATE_IDS` (WP-EV7), `pnpm -r rebuild` og de øvrige portene.
 * Linjebasert og deterministisk: samme inndata gir samme tekst. Alt generatoren ikke forstår gir `ProposalError` (aldri en gjetning), og en vakt-test krever at den innsjekkede fila er nøyaktig det generatoren gir.
 */
export class ProposalError extends Error {}

const SAFE_NAME = /^[A-Za-z0-9(][^:#\n]*$/;

/** Ett portsteg (linjer, uten avsluttende blank linje). */
export function renderGateStep(gate) {
  const ci = gate.ci;
  if (ci === undefined || typeof ci.step_name !== "string" || !SAFE_NAME.test(ci.step_name)) throw new ProposalError(`porten ${gate.id}: ci.step_name mangler eller trenger anførselstegn`);
  const out = [`      - name: ${ci.step_name}`];
  if (ci.if !== undefined) out.push(`        if: ${ci.if}`);
  if (ci.env !== undefined) {
    out.push("        env:");
    for (const [k, v] of Object.entries(ci.env)) out.push(`          ${k}: ${v}`);
  }
  out.push(`        run: ${gateRunLine(gate.id)}`);
  if (!GATE_CALL.test(gateRunLine(gate.id))) throw new ProposalError(`porten ${gate.id}: ugyldig id for et portsteg`);
  return out;
}

const pinOf = (pins, action) => {
  const pin = pins.actions?.[action];
  if (pin === undefined) throw new ProposalError(`ingen pinne for ${action} i config/ci/pins.json`);
  return pin;
};

/** `uses:`-linjen med commit-pinne og versjonskommentar. */
function pinnedUsesLine(line, pins) {
  const m = /^(\s*(?:- )?uses: )([^@\s#]+)@(\S+)(?:\s+#.*)?$/.exec(line);
  if (m === null) throw new ProposalError(`ikke en uses-linje vi forstår: ${JSON.stringify(line.trim())}`);
  const pin = pinOf(pins, m[2]);
  return `${m[1]}${m[2]}@${pin.sha} # ${pin.version}`;
}

const nodeSetupLines = (pins) => [`      - uses: actions/setup-node@${pinOf(pins, "actions/setup-node").sha} # ${pinOf(pins, "actions/setup-node").version}`, "        with:", '          node-version: "22"'];
const gitleaksInstallLines = (pins) => ["      - name: Install gitleaks", "        run: |", ...gitleaksInstallRun(pins).split("\n").map((l) => `          ${l}`)];

/**
 * Forslaget som tekst. `realText` = dagens `ci.yml`, `manifest` = `config/ci/gates.json`, `pins` = `config/ci/pins.json`.
 */
export function renderProposal(realText, manifest, pins) {
  let doc;
  try {
    doc = parseWorkflow(realText);
  } catch (err) {
    if (err instanceof WorkflowParseError) throw new ProposalError(`ci.yml: ${err.message}`);
    throw err;
  }
  const edits = [];
  /** `at` = første linje som erstattes (eller der det settes inn), `remove` = antall linjer som fjernes. */
  const edit = (at, remove, insert) => edits.push({ at, remove, insert, seq: edits.length });
  const jobOf = (id) => manifest.gates.find((g) => g.id === id)?.job ?? null;
  const supplyId = jobOf(SUPPLY_GATE_ID);
  const buildId = jobOf(INSTALL_GATE_ID);
  if (supplyId === null) throw new ProposalError(`manifestet har ingen jobb med porten ${SUPPLY_GATE_ID}`);
  if (buildId === null) throw new ProposalError(`manifestet har ingen jobb med porten ${INSTALL_GATE_ID}`);
  if (supplyId === buildId) throw new ProposalError(`porten ${SUPPLY_GATE_ID} må ligge i en egen jobb, ikke i jobben med ${INSTALL_GATE_ID}`);
  const supplyGates = manifest.gates.filter((g) => g.job === supplyId);
  if (supplyGates.some((g) => !SUPPLY_JOB_GATE_IDS.includes(g.id))) throw new ProposalError(`jobben ${supplyId} tar bare portene ${SUPPLY_JOB_GATE_IDS.join(", ")}`);
  if (supplyGates[0].id !== SUPPLY_GATE_ID) throw new ProposalError(`jobben ${supplyId}: porten ${SUPPLY_GATE_ID} må stå først av portene`);
  for (const [ids, anchor] of [[SUPPLY_JOB_GATE_IDS, SUPPLY_GATE_ID], [PRE_REBUILD_GATE_IDS, INSTALL_GATE_ID]]) {
    for (const id of ids) if (jobOf(id) !== null && jobOf(id) !== jobOf(anchor)) throw new ProposalError(`porten ${id} hører hjemme i jobben med ${anchor}`);
  }
  const wantedJobs = Object.keys(manifest.jobs);
  for (const job of doc.jobs) if (!wantedJobs.includes(job.id)) throw new ProposalError(`jobben ${job.id} finnes ikke i manifestet`);
  for (const id of wantedJobs) if (id !== supplyId && !doc.jobs.some((j) => j.id === id)) throw new ProposalError(`manifestets jobb ${id} finnes ikke i ci.yml`);
  if (!Object.hasOwn(EXPECTED_RUNS_ON, supplyId)) throw new ProposalError(`ingen runs-on i kontrakten for jobben ${supplyId}`);

  for (const job of doc.jobs) {
    if (job.runsOnLine < 0) throw new ProposalError(`jobben ${job.id} har ingen runs-on`);
    if (job.timeoutRaw !== null) throw new ProposalError(`jobben ${job.id} har allerede timeout-minutes: ci.yml er endret siden forslaget ble laget`);
    if (job.id === supplyId) throw new ProposalError(`jobben ${supplyId} finnes allerede i ci.yml (forsyningsjobben lages av generatoren)`);
    edit(job.runsOnLine + 1, 0, [`    timeout-minutes: ${manifest.jobs[job.id].timeout_minutes}`]);

    const gates = manifest.gates.filter((g) => g.job === job.id);
    const replaces = new Map(gates.filter((g) => typeof g.ci?.replaces === "string").map((g) => [g.ci.replaces, g.id]));
    const legacy = job.steps.filter((s) => s.run !== null && replaces.has(s.run));
    if (gates.length > 0) {
      if (legacy.length !== replaces.size) throw new ProposalError(`jobben ${job.id}: fant ${legacy.length} av ${replaces.size} legacy-steg som portene erstatter (ci.yml er endret?)`);
      if (legacy.length === 0) throw new ProposalError(`jobben ${job.id}: ingen legacy-steg å erstatte`);
      legacy.forEach((s, k) => { if (k > 0 && s.index !== legacy[k - 1].index + 1) throw new ProposalError(`jobben ${job.id}: legacy-stegene som erstattes er ikke sammenhengende`); });
      for (const s of legacy) if (s.leadStart !== s.start) throw new ProposalError(`jobben ${job.id}: et erstattet steg har kommentarer foran seg som ville gått tapt`);
    }
    if (job.id === buildId) {
      const installs = job.steps.filter((s) => s.run === PNPM_INSTALL_RUN);
      if (installs.length !== 1 || installs[0].runBlock || installs[0].index > legacy[0].index) throw new ProposalError(`jobben ${job.id}: forventet ett installasjonssteg (\`run: ${PNPM_INSTALL_RUN}\`) foran portene`);
      edit(installs[0].runLine, 1, [`        run: ${SCRIPT_FREE_INSTALL_RUN}`]);
    }

    // Node-oppsettet uten cache står FØR utsjekkingen (i gitleaks-jobben, som i forsyningsjobben), så `setup-node` aldri kjører i PR-ens arbeidstre. Registreres FØR utsjekkingens egne endringer:
    // ved lik posisjon havner lavest rekkefølgenummer først.
    if (job.id === "gitleaks") {
      const checkout = job.steps[0];
      if (checkout?.uses?.action !== "actions/checkout") throw new ProposalError(`jobben ${job.id}: første steg må være actions/checkout (node-oppsettet settes rett før det)`);
      edit(checkout.leadStart, 0, [...nodeSetupLines(pins), ""]);
    }
    let installReplaced = false;
    for (const step of job.steps) {
      if (step.uses !== null) {
        edit(step.usesLine, 1, [pinnedUsesLine(doc.lines[step.usesLine], pins)]);
        if (step.uses.action === "actions/checkout") {
          const current = step.with?.["persist-credentials"];
          if (current !== undefined && current !== "false") throw new ProposalError(`jobben ${job.id}: utsjekkingen setter persist-credentials til noe annet enn false`);
          if (current === undefined) {
            if (step.with !== null) edit(step.withLast + 1, 0, ["          persist-credentials: false"]);
            else edit(step.usesLine + 1, 0, ["        with:", "          persist-credentials: false"]);
          }
        }
      }
      if (job.id === "gitleaks" && step.name === "Install gitleaks") {
        if (step.run === null) throw new ProposalError("gitleaks-jobbens installasjonssteg har ingen run");
        installReplaced = true;
        edit(step.start, step.end - step.start, gitleaksInstallLines(pins));
      }
    }
    if (job.id === "gitleaks" && !installReplaced) throw new ProposalError("gitleaks-jobben har ikke steget «Install gitleaks»");

    if (gates.length > 0) {
      // Portene som leser forsyningskjeden går mellom installasjonen (uten skript) og `pnpm -r rebuild`; de må stå først blant byggjobbens porter i manifestet, ellers ville rekkefølgen i filen avvike.
      const pre = job.id === buildId ? gates.filter((g) => PRE_REBUILD_GATE_IDS.includes(g.id)) : [];
      if (pre.some((g, k) => gates[k] !== g)) throw new ProposalError(`jobben ${job.id}: portene før pnpm -r rebuild (${PRE_REBUILD_GATE_IDS.join(", ")}) må stå først i jobben ${job.id} i manifestet`);
      const block = [];
      const push = (lines) => { if (block.length > 0) block.push(""); block.push(...lines); };
      for (const g of pre) push(renderGateStep(g));
      if (job.id === buildId) push(["      - name: Run install scripts (after allowlist check)", `        run: ${REBUILD_RUN}`]);
      for (const g of gates.slice(pre.length)) push(renderGateStep(g));
      const first = legacy[0];
      const last = legacy[legacy.length - 1];
      edit(first.start, last.end - first.start, block);
    }
  }

  // Forsyningsjobben legges til sist: node uten cache FØR utsjekkingen, så portene. Ingen pnpm og ingen installasjon.
  const checkoutPin = pinOf(pins, "actions/checkout");
  const supplySteps = [
    nodeSetupLines(pins),
    [`      - uses: actions/checkout@${checkoutPin.sha} # ${checkoutPin.version}`, "        with:", "          fetch-depth: 0", "          persist-credentials: false"],
    ...supplyGates.map(renderGateStep)
  ];
  const tail = doc.lines.at(-1) === "" ? doc.lines.length - 1 : doc.lines.length;
  const header = ["", `  ${supplyId}:`, `    runs-on: ${EXPECTED_RUNS_ON[supplyId]}`, `    timeout-minutes: ${manifest.jobs[supplyId].timeout_minutes}`, "    steps:"];
  edit(tail, 0, [...header, ...supplySteps.flatMap((lines, k) => (k === 0 ? lines : ["", ...lines]))]);

  // Anvend nedenfra og opp. Like posisjoner: lavest rekkefølgenummer havner først i utdata.
  const sorted = [...edits].sort((a, b) => b.at - a.at || b.seq - a.seq);
  const ascending = [...edits].sort((a, b) => a.at - b.at || a.seq - b.seq);
  ascending.forEach((e, k) => { if (k > 0 && ascending[k - 1].at + ascending[k - 1].remove > e.at) throw new ProposalError("overlappende endringer i ci.yml (generatoren forstår ikke formen)"); });
  const out = doc.lines.slice();
  for (const e of sorted) out.splice(e.at, e.remove, ...e.insert);
  return out.join("\n");
}

/** `adopted` = den ekte filen ER forslaget (eieren har tatt det i bruk); `current` = forslaget er avledet av den ekte filen slik den er nå; `stale` = ellers (regenerer). */
export function proposalState(realText, proposalText, manifest, pins) {
  if (realText === proposalText) return "adopted";
  return renderProposal(realText, manifest, pins) === proposalText ? "current" : "stale";
}
