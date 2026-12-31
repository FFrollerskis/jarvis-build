/**
 * WP-OPS2b (B3): linjebasert leser og kontraktvakt for GitHub Actions-arbeidsflyten (`ci.yml`) og forslaget (`ops/ci/ci.yml.proposed`).
 * Ingen YAML-avhengighet: leseren forstår KUN den ene formen filen har (2-tegns innrykk, steg som `- nøkkel: verdi`, `with:`/`env:` som tabeller, `run: |`-blokker) og
 * kaster `WorkflowParseError` på alt annet (ankre, flyt-syntaks, `>`-blokker, tab). Kontrakten feiler lukket: en ukjent nøkkel eller et ukjent steg er et brudd, aldri en antakelse.
 *
 * Kontrakten (se `checkWorkflowContract`): D-407-egenskapene beholdes (kun `push` på main, `pull_request` for grener, `concurrency` som avbryter gamle kjøringer), `permissions: contents: read`,
 * nøyaktig jobbene i manifestet (de tre fra `ci.yml` og forsyningsjobben), `timeout-minutes` på hver jobb lik manifestet, hver `uses:` pinnet til 40 hex med versjonskommentar og lik `config/ci/pins.json`,
 * `persist-credentials: false` på hver utsjekking, ingen `pull_request_target`/`secrets.`/hendelses-nyttelast, ingen `${{` i `run:`, ingen matrise/`needs`/andre jobber, og paritet mot `config/ci/gates.json`: hver port med
 * jobb står NØYAKTIG én gang som `node ops/ci/run-gates.mjs --only <id>` i riktig jobb, i manifestets rekkefølge; ingen andre `run:`-linjer enn en liten tillatelsesliste. `with:`/`env:` må stå som blokk (aldri flyt-syntaks).
 * Portene startes ALDRI gjennom pnpm: pnpm laster PR-ens `.pnpmfile.cjs` og `.npmrc` ved hver kommando og legger `node_modules/.bin` først i PATH. Portene i `SUPPLY_JOB_GATE_IDS` (`dependency-check`, `supply-risk`) står
 * derfor i en EGEN jobb uten pnpm og uten installasjon: et `setup-node` UTEN `cache` (cachen kjører `pnpm store path`) FØR utsjekkingen, og portene rett etter utsjekkingen. Byggjobben (den med `install-scripts`)
 * installerer uten skript og pnpmfile og kjører `pnpm -r rebuild` kun etter portene i `PRE_REBUILD_GATE_IDS` (WP-EV7), som leser treet før noe installasjonsskript har kjørt. Den er ikke avhengig av forsyningsjobben:
 * testene kjører også når `dependency-check` eller `supply-risk` er rød (begge jobber må derfor være påkrevde sjekker), mens en rød `install-scripts` alltid stopper `pnpm -r rebuild`.
 * `gitleaks`-jobben installerer ingen pakker og får derfor verken pnpm-oppsett eller cache; også der står `setup-node` før utsjekkingen.
 */

export class WorkflowParseError extends Error {}

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => line.trim() === "";
const isComment = (line) => line.trim().startsWith("#");
const skippable = (line) => isBlank(line) || isComment(line);
const rtrim = (text) => text.replace(/\s+$/, "");
const unquote = (value) => {
  const v = value.trim();
  return v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0]) ? v.slice(1, -1) : v;
};

function parseUses(inline) {
  const m = /^([^@\s#]+)@([^\s#]+)(?:\s+#\s?(.*))?$/.exec(inline);
  if (m === null) return { action: inline, ref: null, comment: null };
  return { action: m[1], ref: m[2], comment: m[3] === undefined ? null : rtrim(m[3]) };
}

function parseStep(lines, index, leadStart, start, end) {
  const step = {
    index, leadStart, start, end, keys: [], name: null, uses: null, usesLine: -1, run: null, runLine: -1, runBlock: false,
    ifExpr: null, ifLine: -1, with: null, withLine: -1, withLast: -1, env: null, envLine: -1, envLines: {}
  };
  let i = start;
  while (i < end) {
    const raw = lines[i];
    if (skippable(raw)) { i++; continue; }
    const text = i === start ? `        ${raw.slice(8)}` : raw;
    const m = /^ {8}([A-Za-z_][\w-]*):(?: +(.*))?$/.exec(text);
    if (m === null) throw new WorkflowParseError(`linje ${i + 1}: uventet steg-linje`);
    const key = m[1];
    const inline = rtrim(m[2] ?? "");
    step.keys.push(key);
    if (key === "with" || key === "env") {
      // Kun blokk: en verdi på samme linje (flyt-YAML, anker, alias, blokktekst) ville være gyldig for GitHub, men usynlig for tillatelseslistene under.
      if (inline !== "" && !inline.startsWith("#")) throw new WorkflowParseError(`linje ${i + 1}: ${key} må stå som blokk (én nøkkel pr. linje)`);
      const map = {};
      const where = {};
      let last = i;
      let j = i + 1;
      for (; j < end; j++) {
        const l = lines[j];
        if (isBlank(l)) continue;
        if (isComment(l)) {
          if (indentOf(l) >= 10) continue;
          break;
        }
        if (indentOf(l) < 10) break;
        const cm = /^ {10}([A-Za-z_][\w.-]*):(?: +(.*))?$/.exec(l);
        if (cm === null) throw new WorkflowParseError(`linje ${j + 1}: uventet ${key}-linje`);
        map[cm[1]] = unquote(rtrim(cm[2] ?? ""));
        where[cm[1]] = j;
        last = j;
      }
      if (key === "with") { step.with = map; step.withLine = i; step.withLast = last; } else { step.env = map; step.envLine = i; step.envLines = where; }
      i = j;
      continue;
    }
    if (key === "run") {
      step.runLine = i;
      if (/^\|[-+]?$/.test(inline)) {
        const content = [];
        let j = i + 1;
        for (; j < end; j++) {
          const l = lines[j];
          if (isBlank(l)) { content.push(""); continue; }
          if (indentOf(l) < 10) break;
          content.push(l.slice(10));
        }
        while (content.length > 0 && content[content.length - 1] === "") content.pop();
        step.run = content.join("\n");
        step.runBlock = true;
        i = j;
        continue;
      }
      if (inline === "" || inline.startsWith(">") || inline.startsWith("|")) throw new WorkflowParseError(`linje ${i + 1}: run-formen støttes ikke`);
      step.run = unquote(inline);
      i++;
      continue;
    }
    if (key === "name") step.name = unquote(inline);
    else if (key === "uses") { step.usesLine = i; step.uses = parseUses(inline); } else if (key === "if") { step.ifExpr = inline; step.ifLine = i; }
    i++;
  }
  return step;
}

function parseSteps(lines, from, to) {
  const starts = [];
  for (let i = from; i < to; i++) {
    const line = lines[i];
    if (skippable(line)) continue;
    if (indentOf(line) === 6 && line.startsWith("      - ")) starts.push(i);
    else if (starts.length === 0 || indentOf(line) < 8) throw new WorkflowParseError(`linje ${i + 1}: uventet linje blant stegene`);
  }
  const ends = starts.map((s, n) => {
    const limit = n + 1 < starts.length ? starts[n + 1] : to;
    let last = s;
    for (let i = s + 1; i < limit; i++) {
      if (isBlank(lines[i]) || (isComment(lines[i]) && indentOf(lines[i]) < 8)) continue;
      last = i;
    }
    return last + 1;
  });
  return starts.map((s, n) => {
    const floor = n === 0 ? from : ends[n - 1];
    let lead = s;
    while (lead - 1 >= floor && isComment(lines[lead - 1]) && indentOf(lines[lead - 1]) <= 6) lead--;
    return parseStep(lines, n, lead, s, ends[n]);
  });
}

function parseJob(lines, id, start, end) {
  const found = [];
  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    if (skippable(line)) continue;
    if (indentOf(line) === 4) {
      const m = /^ {4}([A-Za-z_][\w-]*):(?: +(.*))?$/.exec(line);
      if (m === null) throw new WorkflowParseError(`linje ${i + 1}: ugyldig jobbnøkkel`);
      found.push({ key: m[1], line: i, inline: rtrim(m[2] ?? ""), end });
    } else if (indentOf(line) < 4 || found.length === 0) throw new WorkflowParseError(`linje ${i + 1}: uventet innrykk i jobben ${id}`);
  }
  found.forEach((k, n) => { if (n + 1 < found.length) k.end = found[n + 1].line; });
  const job = { id, start, end, keys: found.map((k) => k.key), runsOn: null, runsOnLine: -1, timeoutRaw: null, permissions: null, permissionsInline: null, steps: [] };
  for (const k of found) {
    if (k.key === "runs-on") { job.runsOn = unquote(k.inline); job.runsOnLine = k.line; } else if (k.key === "timeout-minutes") job.timeoutRaw = k.inline;
    else if (k.key === "permissions") {
      job.permissions = lines.slice(k.line + 1, k.end).filter((l) => !skippable(l)).map(rtrim);
      job.permissionsInline = k.inline;
    }
    else if (k.key === "steps") job.steps = parseSteps(lines, k.line + 1, k.end);
  }
  return job;
}

function parseJobs(lines, jobsTop) {
  const headers = [];
  for (let i = jobsTop.start + 1; i < jobsTop.end; i++) {
    const line = lines[i];
    if (skippable(line)) continue;
    if (indentOf(line) === 2) {
      const m = /^ {2}([A-Za-z_][\w-]*):\s*$/.exec(line);
      if (m === null) throw new WorkflowParseError(`linje ${i + 1}: ugyldig jobblinje`);
      headers.push({ id: m[1], start: i });
    } else if (headers.length === 0) throw new WorkflowParseError(`linje ${i + 1}: uventet linje før første jobb`);
  }
  return headers.map((h, k) => parseJob(lines, h.id, h.start, k + 1 < headers.length ? headers[k + 1].start : jobsTop.end));
}

/** Leser arbeidsflyt-teksten til `{ lines, top, jobs }`. Kaster `WorkflowParseError` for alt utenfor den støttede formen. */
export function parseWorkflow(text) {
  if (typeof text !== "string") throw new WorkflowParseError("arbeidsflyt-teksten må være en streng");
  if (text.includes("\t")) throw new WorkflowParseError("tab-tegn støttes ikke");
  if (text.includes("\r")) throw new WorkflowParseError("CR-tegn støttes ikke (bruk LF)");
  // YAML 1.1 regner disse som linjeskift; en linjebasert leser ville ikke se det en annen leser ser etter dem.
  if (/[\u0085\u2028\u2029]/.test(text)) throw new WorkflowParseError("linjeskilletegnene U+0085, U+2028 og U+2029 støttes ikke (bruk LF)");
  // `trim()` og `\s` regner også U+00A0, U+2003, U+3000, U+FEFF m.fl. som blanke; YAML gjør ikke det (en «kommentar» med et slikt tegn foran er en fortsettelse av forrige verdi). Kun mellomrom og LF godtas.
  const odd = /[^\S \n]/.exec(text);
  if (odd !== null) throw new WorkflowParseError(`linje ${text.slice(0, odd.index).split("\n").length}: blanktegnet U+${odd[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")} støttes ikke (kun mellomrom og LF)`);
  const lines = text.split("\n");
  const top = [];
  lines.forEach((line, i) => {
    if (skippable(line)) return;
    if (indentOf(line) === 0) {
      const m = /^([A-Za-z_][\w-]*):(?: +(.*))?$/.exec(line);
      if (m === null) throw new WorkflowParseError(`linje ${i + 1}: ugyldig toppnivålinje`);
      if (top.some((t) => t.key === m[1])) throw new WorkflowParseError(`linje ${i + 1}: nøkkelen ${m[1]} står to ganger`);
      top.push({ key: m[1], start: i, end: lines.length, inline: rtrim(m[2] ?? ""), body: [] });
    } else if (top.length === 0) throw new WorkflowParseError(`linje ${i + 1}: innrykk før første nøkkel`);
  });
  top.forEach((t, k) => { if (k + 1 < top.length) t.end = top[k + 1].start; });
  for (const t of top) t.body = lines.slice(t.start + 1, t.end).filter((l) => !skippable(l)).map(rtrim);
  const jobsTop = top.find((t) => t.key === "jobs");
  return { lines, top, jobs: jobsTop === undefined ? [] : parseJobs(lines, jobsTop) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kontrakt

export const EXPECTED_ON = Object.freeze(["  push:", "    branches: [main]", "  pull_request:"]);
export const EXPECTED_CONCURRENCY = Object.freeze(["  group: ci-${{ github.workflow }}-${{ github.ref }}", "  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}"]);
export const EXPECTED_RUNS_ON = Object.freeze({ "build-test": "ubuntu-24.04", "windows-git-auth": "windows-latest", gitleaks: "ubuntu-24.04", "supply-chain": "ubuntu-24.04" });
export const PNPM_INSTALL_RUN = "pnpm install --frozen-lockfile";
export const APT_INSTALL_RUN = "sudo apt-get update && sudo apt-get install -y age postgresql-client";
/** Porten som vurderer avhengighetsendringer: den kjører før noe fra PR-ens avhengigheter er installert eller startet (den har selv ingen avhengigheter, så den trenger dem heller ikke). */
export const SUPPLY_GATE_ID = "dependency-check";
/** Portene i den egne forsyningsjobben (jobben til `SUPPLY_GATE_ID`): den installerer ingenting, så de trenger verken pnpm eller `node_modules`. Rekkefølgen følger manifestet, `SUPPLY_GATE_ID` først. */
export const SUPPLY_JOB_GATE_IDS = Object.freeze(["dependency-check", "supply-risk"]);
/** Porten for installasjonsskript: jobben den står i er byggjobben (installasjonen uten skript og `pnpm -r rebuild`). */
export const INSTALL_GATE_ID = "install-scripts";
/** WP-EV7: portene som leser forsyningskjeden og MÅ kjøre før `pnpm -r rebuild` (etter installasjonen uten skript): ingen avhengighetskode har da kjørt og kunnet endre det de leser. */
export const PRE_REBUILD_GATE_IDS = Object.freeze(["install-scripts", "sbom"]);
export const SCRIPT_FREE_INSTALL_RUN = "pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile";
/** Kjører avhengighetenes installasjonsskript ETTER forsyningsporten. `-r` er nødvendig: uten den bygger pnpm bare rotpakkens undertre, og arbeidsområdepakkenes avhengigheter (embedded-postgres) mister symlenkene sine. */
export const REBUILD_RUN = "pnpm -r rebuild";
/** Portene startes med Node direkte, aldri gjennom pnpm: pnpm laster PR-ens `.pnpmfile.cjs` og `.npmrc` ved hver kommando, og `pnpm run` legger `node_modules/.bin` først i PATH. */
export const GATE_CALL = /^node ops\/ci\/run-gates\.mjs --only ([a-z][a-z0-9-]*)$/;
export const gateRunLine = (id) => `node ops/ci/run-gates.mjs --only ${id}`;
/** `setup-node` uten `cache`: brukt foran forsyningsporten og i `gitleaks`-jobben (cachen kjører `pnpm store path`, som laster PR-ens filer). */
const NODE_ONLY_WITH = Object.freeze({ "node-version": "22" });

const TOP_KEYS = ["name", "on", "concurrency", "permissions", "jobs"];
const JOB_KEYS = ["runs-on", "timeout-minutes", "permissions", "steps"];
const STEP_KEYS = ["name", "uses", "with", "run", "if", "env"];
const WITH_ALLOWED = Object.freeze({
  "actions/checkout": Object.freeze({ "fetch-depth": "0", "persist-credentials": "false" }),
  "actions/setup-node": Object.freeze({ "node-version": "22", cache: "pnpm" }),
  "pnpm/action-setup": Object.freeze({})
});

/** Nedlastingssteget for gitleaks: pinnet versjon, `curl -f`, og `sha256sum -c` mot utgiverens egen sjekksum (fra `config/ci/pins.json`). Kilden for BÅDE generatoren og kontrollen. */
export function gitleaksInstallRun(pins) {
  const tool = pins.tools.gitleaks;
  return [
    'tool_dir="$RUNNER_TEMP/gitleaks-dl"',
    'mkdir -p "$tool_dir" "$RUNNER_TEMP/bin"',
    'cd "$tool_dir"',
    `curl -fsSL --retry 3 -o gitleaks.tar.gz ${tool.url}`,
    `echo "${tool.sha256}  gitleaks.tar.gz" | sha256sum -c -`,
    'tar -xzf gitleaks.tar.gz -C "$RUNNER_TEMP/bin" gitleaks',
    'chmod +x "$RUNNER_TEMP/bin/gitleaks"',
    'echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"'
  ].join("\n");
}

const sameLines = (a, b) => a.length === b.length && a.every((line, i) => line === b[i]);
const sameMap = (a, b) => {
  const x = a ?? {};
  const y = b ?? {};
  const kx = Object.keys(x).sort();
  const ky = Object.keys(y).sort();
  return kx.length === ky.length && kx.every((k, i) => k === ky[i] && x[k] === y[k]);
};

/** Problemer for et steg som laster ned noe (`curl`/`wget`): må ha `curl -f`, `sha256sum -c`, ingen rør til skall, og for gitleaks den pinnede sjekksummen og URL-en. */
function downloadProblems(run, pins) {
  const problems = [];
  if (!/\b(?:curl|wget)\b/.test(run)) return problems;
  if (!/\bsha256sum\s+-c\b/.test(run)) problems.push("download_checksum_missing");
  if (/\bcurl\b/.test(run) && !/\bcurl\s+(?:-\S*f\S*|--fail)\b/.test(run)) problems.push("download_curl_not_fail");
  if (/\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/.test(run)) problems.push("download_piped_to_shell");
  if (/releases\/download/.test(run)) {
    const tool = pins.tools?.gitleaks;
    if (tool === undefined || !run.includes(tool.sha256) || !run.includes(tool.url)) problems.push("download_not_pinned");
  }
  return problems;
}

/**
 * Kontrollerer en arbeidsflyt-tekst mot kontrakten. Returnerer en liste med kortkoder (tom = OK). `manifest` = innlastet `config/ci/gates.json`, `pins` = `config/ci/pins.json`.
 */
export function checkWorkflowContract(text, { manifest, pins }) {
  const problems = [];
  const add = (code) => { if (!problems.includes(code)) problems.push(code); };
  let doc;
  try {
    doc = parseWorkflow(text);
  } catch (err) {
    if (err instanceof WorkflowParseError) return [`parse_error: ${err.message}`];
    throw err;
  }
  const { lines } = doc;
  const allowedExpressionLines = new Set();

  for (const t of doc.top) if (!TOP_KEYS.includes(t.key)) add(`top_key_not_allowed:${t.key}`);
  for (const key of TOP_KEYS) if (!doc.top.some((t) => t.key === key)) add(`top_key_missing:${key}`);
  const topOf = (key) => doc.top.find((t) => t.key === key);
  if (topOf("name")?.inline !== "CI") add("name_mismatch");
  const on = topOf("on");
  if (on !== undefined && (on.inline !== "" || !sameLines(on.body, EXPECTED_ON))) add("trigger_mismatch");
  const concurrency = topOf("concurrency");
  if (concurrency !== undefined) {
    if (concurrency.inline !== "" || !sameLines(concurrency.body, EXPECTED_CONCURRENCY)) add("concurrency_mismatch");
    for (let i = concurrency.start + 1; i < concurrency.end; i++) if (!skippable(lines[i])) allowedExpressionLines.add(i);
  }
  const permissions = topOf("permissions");
  if (permissions !== undefined && (permissions.inline !== "" || !sameLines(permissions.body, ["  contents: read"]))) add("permissions_mismatch");

  const wantedJobs = Object.keys(manifest.jobs);
  const gotJobs = doc.jobs.map((j) => j.id);
  for (const id of gotJobs) if (!wantedJobs.includes(id)) add(`job_unknown:${id}`);
  for (const id of wantedJobs) if (!gotJobs.includes(id)) add(`job_missing:${id}`);
  if (new Set(gotJobs).size !== gotJobs.length) add("job_duplicate");

  const idSet = new Set(manifest.gates.map((g) => g.id));
  const gateSteps = [];
  const jobOf = (id) => manifest.gates.find((g) => g.id === id)?.job ?? null;
  const supplyJob = jobOf(SUPPLY_GATE_ID);
  const buildJob = jobOf(INSTALL_GATE_ID);
  for (const job of doc.jobs) {
    const noInstallJob = job.id === "gitleaks" || job.id === supplyJob;
    for (const k of job.keys) if (!JOB_KEYS.includes(k)) add(`job_key_not_allowed:${job.id}:${k}`);
    if (new Set(job.keys).size !== job.keys.length) add(`job_key_duplicate:${job.id}`);
    if (job.runsOn !== EXPECTED_RUNS_ON[job.id]) add(`job_runs_on:${job.id}`);
    const wantTimeout = manifest.jobs[job.id]?.timeout_minutes;
    if (job.timeoutRaw === null) add(`job_timeout_missing:${job.id}`);
    else if (!/^[1-9]\d*$/.test(job.timeoutRaw) || Number(job.timeoutRaw) !== wantTimeout) add(`job_timeout_mismatch:${job.id}`);
    if (job.permissions !== null && (job.permissionsInline !== "" || !sameLines(job.permissions, ["      contents: read"]))) add(`job_permissions_widened:${job.id}`);

    job.steps.forEach((step, n) => {
      const where = `${job.id}:${n}`;
      for (const k of step.keys) if (!STEP_KEYS.includes(k)) add(`step_key_not_allowed:${where}:${k}`);
      if (new Set(step.keys).size !== step.keys.length) add(`step_key_duplicate:${where}`);
      if ((step.uses === null) === (step.run === null)) add(`step_needs_uses_xor_run:${where}`);
      if (step.uses !== null) {
        const u = step.uses;
        const pin = pins.actions?.[u.action];
        if (pin === undefined) add(`uses_unknown_action:${u.action}`);
        else {
          if (u.ref === null || !/^[0-9a-f]{40}$/.test(u.ref)) add(`uses_not_pinned:${u.action}`);
          else if (u.ref !== pin.sha) add(`uses_pin_mismatch:${u.action}`);
          if (u.comment !== pin.version) add(`uses_version_comment:${u.action}`);
        }
        const allowedWith = noInstallJob && u.action === "actions/setup-node" ? NODE_ONLY_WITH : WITH_ALLOWED[u.action] ?? {};
        for (const [k, v] of Object.entries(step.with ?? {})) if (allowedWith[k] !== v) add(`with_not_allowed:${u.action}:${k}`);
        if (noInstallJob && u.action === "pnpm/action-setup") add(`pnpm_setup_not_allowed:${job.id}`);
        if (u.action === "actions/checkout") {
          if (step.with?.["persist-credentials"] !== "false") add(`checkout_persist_credentials:${job.id}`);
          if ((job.id === buildJob || noInstallJob) && step.with?.["fetch-depth"] !== "0") add(`checkout_fetch_depth:${job.id}`);
        }
        if (step.ifExpr !== null) add(`step_if_not_allowed:${where}`);
        if (step.env !== null) add(`step_env_not_allowed:${where}`);
      } else if (step.run !== null) {
        const run = step.run;
        if (step.with !== null) add(`step_with_without_uses:${where}`);
        for (const p of downloadProblems(run, pins)) add(`${p}:${where}`);
        if (run.includes("${{")) add(`run_expression:${where}`);
        const call = GATE_CALL.exec(run);
        if (call !== null) gateSteps.push({ job, step, id: call[1], where });
        else if (/\bci:gates\b|run-gates\.mjs/.test(run)) add(`gate_call_malformed:${where}`);
        else if (run === PNPM_INSTALL_RUN && job.id === buildJob) add(`install_runs_scripts:${where}`);
        else if (job.id !== supplyJob && (run === PNPM_INSTALL_RUN || ((run === SCRIPT_FREE_INSTALL_RUN || run === REBUILD_RUN) && job.id === buildJob))) {
          if (step.ifExpr !== null) add(`step_if_not_allowed:${where}`);
          if (step.env !== null) add(`step_env_not_allowed:${where}`);
        } else if (run === APT_INSTALL_RUN && job.id === buildJob) {
          if (step.ifExpr !== null) add(`step_if_not_allowed:${where}`);
          if (step.env !== null) add(`step_env_not_allowed:${where}`);
        } else if (job.id === "gitleaks" && step.name === "Install gitleaks" && run === gitleaksInstallRun(pins)) {
          if (step.ifExpr !== null) add(`step_if_not_allowed:${where}`);
          if (step.env !== null) add(`step_env_not_allowed:${where}`);
        } else add(`run_not_allowed:${where}`);
      }
    });
  }

  // Paritet mot portmanifestet.
  const gatesByJob = new Map();
  for (const g of manifest.gates) {
    if (g.job === null) continue;
    if (!gatesByJob.has(g.job)) gatesByJob.set(g.job, []);
    gatesByJob.get(g.job).push(g);
  }
  for (const g of manifest.gates) {
    const found = gateSteps.filter((s) => s.id === g.id);
    if (g.job === null) {
      if (found.length > 0) add(`gate_not_in_ci:${g.id}`);
      continue;
    }
    const inJob = found.filter((s) => s.job.id === g.job);
    if (found.length > inJob.length) add(`gate_wrong_job:${g.id}`);
    if (inJob.length === 0) add(`gate_missing:${g.id}`);
    if (inJob.length > 1) add(`gate_duplicate:${g.id}`);
    const ci = g.ci ?? {};
    for (const s of inJob) {
      if (s.step.name !== ci.step_name) add(`gate_step_name:${g.id}`);
      if ((s.step.ifExpr ?? null) !== (ci.if ?? null)) add(`gate_if:${g.id}`);
      else if (s.step.ifLine >= 0) allowedExpressionLines.add(s.step.ifLine);
      if (!sameMap(s.step.env, ci.env)) add(`gate_env:${g.id}`);
      else for (const line of Object.values(s.step.envLines)) allowedExpressionLines.add(line);
    }
  }
  for (const s of gateSteps) if (!idSet.has(s.id)) add(`gate_unknown:${s.id}`);
  for (const [jobId, gates] of gatesByJob) {
    const order = gateSteps.filter((s) => s.job.id === jobId && idSet.has(s.id)).map((s) => s.id);
    const want = gates.map((g) => g.id).filter((id) => order.includes(id));
    if (order.join(",") !== want.join(",")) add(`gate_order:${jobId}`);
  }

  // Node-oppsettet uten cache står FØRST, før utsjekkingen: `setup-node` kjører da aldri i PR-ens arbeidstre (yarn via `.yarnrc*` kan ellers kjøre repo-skript). Gjelder forsyningsjobben og gitleaks-jobben.
  const nodeThenCheckout = ([node, checkout]) => node?.uses?.action === "actions/setup-node" && sameMap(node.with, NODE_ONLY_WITH) && checkout?.uses?.action === "actions/checkout";
  const stepsOf = (id) => doc.jobs.find((j) => j.id === id)?.steps;
  for (const id of new Set(["gitleaks", supplyJob])) {
    const steps = id === null ? undefined : stepsOf(id);
    if (steps !== undefined && !nodeThenCheckout(steps)) add(`node_setup_not_first:${id}`);
  }

  // Forsyningsjobben: porten er steg 3, rett etter node-oppsettet uten cache og utsjekkingen; jobben er ikke byggjobben, og alle forsyningsportene står der.
  if (supplyJob === null) add("supply_gate_missing");
  else {
    const steps = stepsOf(supplyJob) ?? [];
    const gate = steps.findIndex((step) => step.run === gateRunLine(SUPPLY_GATE_ID));
    if (gate >= 0 && !(gate === 2 && nodeThenCheckout(steps))) add(`supply_gate_not_first:${supplyJob}`);
    if (supplyJob === buildJob) add(`supply_job_shared:${supplyJob}`);
    for (const id of SUPPLY_JOB_GATE_IDS) if (jobOf(id) !== null && jobOf(id) !== supplyJob) add(`supply_gate_job:${id}`);
  }

  // Byggjobben: nøyaktig én skriptfri installasjon og én `pnpm -r rebuild` etter den, med portene i `PRE_REBUILD_GATE_IDS` mellom.
  if (buildJob === null) add("install_gate_missing");
  else {
    const steps = stepsOf(buildJob) ?? [];
    const indexesOf = (run) => steps.flatMap((step, n) => (step.run === run ? [n] : []));
    const installs = indexesOf(SCRIPT_FREE_INSTALL_RUN);
    const rebuilds = indexesOf(REBUILD_RUN);
    if (installs.length !== 1) add(`supply_install_count:${buildJob}`);
    if (rebuilds.length !== 1) add(`supply_rebuild_count:${buildJob}`);
    if (installs.length === 1 && rebuilds.length === 1 && rebuilds[0] < installs[0]) add(`supply_order:${buildJob}`);
    for (const id of PRE_REBUILD_GATE_IDS) {
      if (jobOf(id) !== null && jobOf(id) !== buildJob) add(`pre_rebuild_job:${id}`);
      const at = indexesOf(gateRunLine(id))[0];
      if (at !== undefined && !(installs.length === 1 && rebuilds.length === 1 && installs[0] < at && at < rebuilds[0])) add(`pre_rebuild_order:${id}`);
    }
  }

  // Tekstskanning av alle linjer som ikke er rene kommentarer.
  lines.forEach((line, i) => {
    if (isComment(line)) return;
    if (/pull_request_target/.test(line)) add("forbidden_pull_request_target");
    if (/\bsecrets\s*[.[]/.test(line)) add("forbidden_secrets");
    if (/\bgithub\.event\./.test(line)) add("forbidden_event_payload");
    if (line.includes("${{") && !allowedExpressionLines.has(i)) add(`expression_not_allowed:L${i + 1}`);
  });
  return problems;
}

/**
 * `.github/` skal inneholde `workflows/ci.yml` og kan i tillegg inneholde `CODEOWNERS` (eierens dokumenterte steg i `ops/security/github-governance/`). Alt annet (andre arbeidsflyter, handlinger,
 * dependabot) er ikke tillatt. `files` = repo-relative stier under `.github/`.
 */
export function githubTreeProblems(files) {
  const required = [".github/workflows/ci.yml"];
  const optional = [".github/CODEOWNERS"];
  return [
    ...files.filter((f) => !required.includes(f) && !optional.includes(f)).map((f) => `github_file_not_allowed:${f}`),
    ...required.filter((a) => !files.includes(a)).map((a) => `github_file_missing:${a}`)
  ];
}

const stepSignature = (step) => `${step.name ?? ""}|${step.uses?.action ?? ""}|${step.name === "Install gitleaks" ? "" : step.run === SCRIPT_FREE_INSTALL_RUN ? PNPM_INSTALL_RUN : step.run ?? ""}`;

/** Forsyningsjobben, som generatoren lager fra grunnen: node-oppsett uten cache, utsjekking og jobbens porter i manifestets rekkefølge, ingenting annet. */
function isSupplyJobShape(job, manifest) {
  const [node, checkout, ...gates] = job.steps;
  const wanted = manifest.gates.filter((g) => g.job === job.id).map((g) => gateRunLine(g.id));
  return node?.uses?.action === "actions/setup-node" && sameMap(node.with, NODE_ONLY_WITH) && checkout?.uses?.action === "actions/checkout" && sameLines(gates.map((s) => s.run ?? ""), wanted);
}

/**
 * «Forslag = dagens ci.yml + nøyaktig de nye stegene»: toppnivå (navn, triggere, concurrency, permissions) og `runs-on` er uendret; hvert steg i den ekte filen er enten beholdt (samme navn/handling/kommando,
 * i samme rekkefølge; installasjonen i byggjobben får i tillegg flaggene uten skript) eller erstattet av porten dets `ci.replaces` navngir; alt annet i forslaget er et portsteg, `pnpm -r rebuild` i
 * byggjobben, et `setup-node` uten cache først i gitleaks-jobben (som mangler node-oppsett) eller den ene nye jobben: forsyningsjobben, med nøyaktig stegene i `isSupplyJobShape`.
 */
export function stepsAgainstReal(realText, proposalText, manifest) {
  const problems = [];
  const real = parseWorkflow(realText);
  const prop = parseWorkflow(proposalText);
  const replaced = new Set(manifest.gates.map((g) => g.ci?.replaces).filter((r) => typeof r === "string"));
  const supplyJob = manifest.gates.find((g) => g.id === SUPPLY_GATE_ID)?.job ?? null;
  const buildJob = manifest.gates.find((g) => g.id === INSTALL_GATE_ID)?.job ?? null;
  for (const key of ["name", "on", "concurrency", "permissions"]) {
    const a = real.top.find((t) => t.key === key);
    const b = prop.top.find((t) => t.key === key);
    if (a === undefined || b === undefined || a.inline !== b.inline || !sameLines(a.body, b.body)) problems.push(`top_changed:${key}`);
  }
  for (const pj of prop.jobs) {
    if (real.jobs.some((rj) => rj.id === pj.id)) continue;
    if (pj.id !== supplyJob) problems.push(`proposal_job_not_in_real:${pj.id}`);
    else if (!isSupplyJobShape(pj, manifest)) problems.push(`new_job_unexpected_steps:${pj.id}`);
  }
  if (supplyJob !== null && !prop.jobs.some((j) => j.id === supplyJob)) problems.push(`new_job_missing:${supplyJob}`);
  for (const rj of real.jobs) {
    const pj = prop.jobs.find((j) => j.id === rj.id);
    if (pj === undefined) { problems.push(`real_job_missing_in_proposal:${rj.id}`); continue; }
    if (pj.runsOn !== rj.runsOn) problems.push(`runs_on_changed:${rj.id}`);
    const kept = rj.steps.filter((s) => !(s.run !== null && replaced.has(s.run))).map(stepSignature);
    const isAddedNode = (s) => s.uses?.action === "actions/setup-node" && s.with?.cache === undefined && rj.id === "gitleaks" && !rj.steps.some((x) => x.uses?.action === s.uses.action);
    const isAdded = (s) => (s.run !== null && (GATE_CALL.test(s.run) || (s.run === REBUILD_RUN && rj.id === buildJob))) || isAddedNode(s);
    const got = pj.steps.filter((s) => !isAdded(s)).map(stepSignature);
    if (kept.join("\n") !== got.join("\n")) problems.push(`steps_differ_from_real:${rj.id}`);
  }
  return problems;
}
