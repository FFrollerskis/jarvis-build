import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildExport, emptyStatus } from "../../backup/lib/state.mjs";
import { guardedSkipFindings } from "./skip-guard.mjs";

/**
 * WP-JX0 (K7/K8): JX-0 NAS-baseline (`nas-jx-baseline.sh`). Testes uten ekte docker: en falsk `docker` på PATH svarer med innlagte utdata (bash, ingen node-start per oppslag), så statuslogikken for J00-J10,
 * eksit-kodene, tørrkjøringslisten og at INGEN verdi lekker er bevist. Hemmeligheter bygges ved kjøring (en bokstavelig token-streng i kilden ville feilet gitleaks). Det beviser IKKE noe om den ekte NAS-en:
 * det er hele poenget med å kjøre scriptet der (NOT VERIFIED). J02 og J08 kjører i tillegg de EKTE JS-uttrekkene (ut av scriptet) mot en ekte lokal HTTP-tjener og den ekte backup-eksporten.
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/acceptance/nas-jx-baseline.sh");
const REAL_RECORDER = join(ROOT, "ops/acceptance/record-evidence.mjs");
const SRC = readFileSync(SCRIPT, "utf8");
const LATENCY_JS = /^LATENCY_JS='(.*)'$/m.exec(SRC)?.[1] ?? "";
const RECOVERY_JS = /^RECOVERY_JS='(.*)'$/m.exec(SRC)?.[1] ?? "";
const FAKE_GH_TOKEN = `${["gh", "p_"].join("")}${"a".repeat(36)}`;
const FAKE_BEARER = `Bearer ${"b".repeat(40)}`;
const FAKE_PWD = `${["s3", "cr3t"].join("")}-${"Z".repeat(12)}`;
const realBin = (name) => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const REAL_DATE = realBin("date");
const REAL_ID = realBin("id");
const REAL_GIT = realBin("git");
const daysAgo = (d) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
const httpGetText = (url) =>
  new Promise((resolveText, reject) => {
    httpGet(url, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolveText(body));
    }).on("error", reject);
  });
const startedAt = (hoursAgo) => `${new Date(Date.now() - hoursAgo * 3_600_000).toISOString().slice(0, 19)}.123456789Z`;

const SERVICES = ["postgres", "db-bootstrap", "langfuse", "infisical-redis", "infisical", "migrate", "api", "worker", "voice-gateway", "browser-gateway"];
const ONESHOT = ["db-bootstrap", "migrate"];
const NOHEALTH = ["langfuse", "infisical", "worker"];
function inspectRows(over = {}, hours = 30) {
  return SERVICES.map((s) => {
    const base = { state: ONESHOT.includes(s) ? "exited" : "running", health: NOHEALTH.includes(s) || ONESHOT.includes(s) ? "none" : "healthy", restarts: "0", policy: ONESHOT.includes(s) ? "no" : "unless-stopped", started: startedAt(hours) };
    const o = { ...base, ...(over[s] ?? {}) };
    return `${s}|${o.state}|${o.health}|${o.restarts}|${o.policy}|${o.started}`;
  }).join("\n");
}
const LATENCY_OK = "live=n20,ok20,p50=3,p95=9 ready=n20,ok20,p50=4,p95=12";
const RECOVERY_OK = "backup=ok restore=ok offsite=ok backup_age_h=3 interval_h=24 backup_s=12 restore_s=120 restore_age_h=48 offsite_age_h=5";
const DEFAULTS = {
  psFails: "0", ids: "abc123abc1230\nabc123abc1231\nabc123abc1232", inspect: inspectRows(), select1: "1", latency: LATENCY_OK, recovery: RECOVERY_OK, logs: '{"msg":"heartbeat"}', logsFail: "0",
  win_model: "ok 120|118|850|900|880|1200", win_tools: "ok 30|29|-1|200|190|-1", win_tasks: "ok 10|10|-1|70|68|-1",
  cost7: "ok CHAT:5000 BACKGROUND:1200", cost30: "ok CHAT:20000 BACKGROUND:5000 EXTRACT:300",
  followups: "ok 4|1|20|3", loops: "ok 2|9", meetcommit: "ok 1|5|2", push: "ok sent:12 failed:1", vector: "ok 0.8.0", langfuseOk: "1",
  count_business_companies: "ok 12", count_business_contacts: "ok 40", count_business_leads: "ok 7", count_business_opportunities: "ok 5", count_business_activities: "ok 300", count_business_followups: "ok 27",
  count_business_open_loops: "ok 11", count_business_scores: "ok 12", count_business_churn_assessments: "ok 3", count_business_change_log: "ok 44"
};

function fakeEnv(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-jx-"));
  const cfg = { ...DEFAULTS, ...overrides };
  const tables = cfg.tables ?? {};
  delete cfg.tables;
  for (const [key, value] of Object.entries(cfg)) if (value !== undefined) writeFileSync(join(dir, `v_${key}`), String(value));
  for (const [name, value] of Object.entries(tables)) writeFileSync(join(dir, `t_${name}`), String(value));
  const sh = `#!/usr/bin/env bash
D="${dir}"
val() { [ -f "$D/v_$1" ] && cat "$D/v_$1"; }
tbl() { if [ -f "$D/t_$1" ]; then cat "$D/t_$1"; else printf t; fi; }
printf '%s\\n' "$*" >> "$D/calls.log"
args="$*"
last="\${@: -1}"
[ -n "$(val allStderr)" ] && val allStderr >&2
if [ "$1" = "inspect" ]; then [ -n "$(val inspectFails)" ] && exit 1; val inspect; echo; exit 0; fi
case "$args" in
  *" ps -a -q"*) val ids; echo; exit 0;;
  *" ps -q"*) [ "$(val psFails)" = "1" ] && exit 1; echo cid123; exit 0;;
  *" logs "*) [ "$(val logsFail)" = "1" ] && exit 1; val logs; echo; exit 0;;
  *"exec -T api node -e"*)
    case "$last" in
      *"/live"*) if [ -n "$(val latencyPort)" ]; then JARVIS_API_PORT="$(val latencyPort)" node -e "$last"; else val latency; echo; fi; exit 0;;
      *JARVIS_BACKUP_STATUS_FILE*) if [ -n "$(val recoveryFile)" ]; then JARVIS_BACKUP_STATUS_FILE="$(val recoveryFile)" node -e "$last"; else val recovery; echo; fi; exit 0;;
    esac; exit 0;;
  *"exec -T postgres"*)
    if [ "$last" = "SELECT 1" ]; then val select1; echo; exit 0; fi
    # flap: databasen svarer på SELECT 1 men feiler på alt etter det (strøm- eller nettverksbrudd midt i kjøringen)
    [ -n "$(val flap)" ] && exit 1
    case "$last" in
      *to_regclass*) name="\${last#*public.}"; name="\${name%%\\'*}"; tbl "$name"; echo; exit 0;;
      *pg_extension*) val vector; echo; exit 0;;
      *percentile_cont*) val win_model; echo; exit 0;;
      *"FROM tool_executions"*) val win_tools; echo; exit 0;;
      *"FROM tasks"*) val win_tasks; echo; exit 0;;
      *"days => 7)"*) val cost7; echo; exit 0;;
      *"days => 30)"*) val cost30; echo; exit 0;;
      *FILTER*"FROM business_followups"*) val followups; echo; exit 0;;
      *FILTER*"FROM business_open_loops"*) val loops; echo; exit 0;;
      *FILTER*"FROM comms_meeting_commitments"*) val meetcommit; echo; exit 0;;
      *"FROM audit_events"*) val push; echo; exit 0;;
      *"FROM business_"*) t="\${last##*FROM }"; t="\${t%% *}"; val "count_$t"; echo; exit 0;;
    esac; exit 0;;
esac
exit 0
`;
  writeFileSync(join(dir, "docker"), sh);
  chmodSync(join(dir, "docker"), 0o755);
  // Valgfrie falske `date` (fast tidsstempel for evidensfilens navn) og `id` (plantede bruker-/gruppenavn): alt annet går videre til de ekte programmene.
  if (cfg.fixedStamp !== undefined) {
    writeFileSync(join(dir, "date"), `#!/usr/bin/env bash\nif [ "$*" = "-u +%Y%m%dT%H%M%SZ" ]; then printf '%s\\n' "${cfg.fixedStamp}"; exit 0; fi\nexec ${REAL_DATE} "$@"\n`);
    chmodSync(join(dir, "date"), 0o755);
  }
  if (cfg.fakeUser !== undefined) {
    writeFileSync(join(dir, "id"), `#!/usr/bin/env bash\ncase "$*" in "-un") echo "${cfg.fakeUser}";; "-gn") echo "${cfg.fakeGroup}";; *) exec ${REAL_ID} "$@";; esac\n`);
    chmodSync(join(dir, "id"), 0o755);
  }
  // Valgfri falsk `git` som svarer på `rev-parse` med en plantet tekst (alt annet går til den ekte git): beviser at J00 aldri viser noe annet enn rensede heksadesimale tegn.
  if (cfg.fakeSha !== undefined) {
    writeFileSync(join(dir, "git"), `#!/usr/bin/env bash\ncase "$*" in *rev-parse*) printf '%s\\n' "${cfg.fakeSha}"; exit 0;; esac\nexec ${REAL_GIT} "$@"\n`);
    chmodSync(join(dir, "git"), 0o755);
  }
  return dir;
}

/** Etterligner KUN `--scan`-kontrakten til record-evidence.mjs («CRASH_ME» krasjer den, «TRUNCATE_ME» gir avkortet=1). */
function fakeRecorder() {
  const file = join(mkdtempSync(join(tmpdir(), "fake-rec-")), "record-evidence.mjs");
  writeFileSync(file, `import { readFileSync } from "node:fs";
const t = readFileSync(0, "utf8");
if (process.argv[2] !== "--scan") process.exit(9);
if (t.includes("CRASH_ME")) process.exit(7);
const out = [];
const gh = (t.match(/gh[p]_[A-Za-z0-9]{20,}/g) ?? []).length; if (gh) out.push("github_token=" + gh);
const bearer = (t.match(/Bearer [A-Za-z0-9._~+/=-]{16,}/g) ?? []).length; if (bearer) out.push("bearer=" + bearer);
if (t.includes("TRUNCATE_ME")) out.push("avkortet=1");
if (out.length) console.log(out.join("\\n"));
process.exit(gh + bearer > 0 ? 1 : 0);
`);
  return file;
}

function tempRepo({ dirty = false, branch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jx-repo-"));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" };
  const g = (...a) => spawnSync("git", a, { cwd: dir, encoding: "utf8", env });
  g("init", "-q");
  writeFileSync(join(dir, "a.txt"), "a");
  g("add", ".");
  g("commit", "-q", "-m", "x");
  if (branch !== undefined) g("checkout", "-q", "-b", branch);
  if (dirty) writeFileSync(join(dir, "b.txt"), "b");
  return dir;
}
const SHARED_REPO = tempRepo();

/** En evidensmappe med en ferskt datert HF1/HF2-gate-fil (J09 PASS) og valgfrie benchmark-filer (J07). `gateExit` er exit-linjen i gate-filen (0 = bestått kjøring); `gateBody` erstatter hele filen. */
function evidenceDir({ gateDaysAgo = 1, gateExit = 0, gateBody, benchmarks = [], sub } = {}) {
  const base = mkdtempSync(join(tmpdir(), "jx-evid-"));
  const dir = sub === undefined ? base : join(base, sub);
  if (sub !== undefined) mkdirSync(dir, { recursive: true });
  if (gateDaysAgo !== null) writeFileSync(join(dir, `${daysAgo(gateDaysAgo)}-hf-0-gate.md`), gateBody ?? `# Evidens\n\n- **Exit:** ${gateExit}\n\nUtdata uten hemmeligheter\n`);
  for (const [i, b] of benchmarks.entries()) writeFileSync(join(dir, `${daysAgo(2 + i)}-voice-benchmark${b.nameSuffix ?? i}.md`), `# Evidens\n\n- **Exit:** ${b.exit ?? 0}\n\n## Utdata\n\n${b.body ?? `{"samples": ${b.samples}, "wer": 0.1}`}\n`);
  return dir;
}

function run({ env = {}, overrides = {}, recorder = fakeRecorder(), evid = evidenceDir(), out = mkdtempSync(join(tmpdir(), "jx-out-")), args = [], cwd, script = SCRIPT } = {}) {
  const fake = fakeEnv(overrides);
  const res = spawnSync("bash", [...args, script], {
    env: { ...process.env, PATH: `${fake}:${process.env.PATH}`, JARVIS_ACCEPTANCE_OUT_DIR: out, JARVIS_EVIDENCE_RECORDER: recorder, JARVIS_ACCEPTANCE_GIT_ROOT: SHARED_REPO, JARVIS_ACCEPTANCE_EVIDENCE_DIR: evid, ...env },
    encoding: "utf8", timeout: 90_000, ...(cwd ? { cwd } : {})
  });
  const calls = existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8") : "";
  return { ...res, text: res.stdout + res.stderr, outDir: out, calls };
}
const rowOf = (text, id) => (text.split("\n").find((l) => l.startsWith(id)) ?? "");
const evidenceOf = (res) => readFileSync(join(res.outDir, readdirSync(res.outDir).find((f) => f.startsWith("nas-jx-baseline-"))), "utf8");
const statusOf = (res, id) => rowOf(res.text, id).split(/\s+/)[1];

// Hvilepunkt mellom testene (som i nas-hf1-hf2-gate.test.mjs): synkrone spawnSync-kall back-til-back gir vitest en RPC-frist på 60 s.
beforeEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
});
vi.setConfig({ testTimeout: 120_000 });

describe("nas-jx-baseline.sh: tørrkjøring, struktur og ren lesing", () => {
  it("er gyldig bash, tørrkjøringen lister alle elleve sjekker uten å kjøre docker, og scriptet nekter å kjøre med sporing (bash -x)", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    const res = spawnSync("bash", [SCRIPT], { env: { ...process.env, JARVIS_ACCEPTANCE_DRY_RUN: "1", PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    expect(res.status).toBe(0);
    for (const id of ["J00_code_version", "J01_service_health", "J02_api_latency", "J03_windows_24h_7d", "J04_cost_7d_30d", "J05_reminder_like", "J06_crm_scope", "J07_voice", "J08_recovery_evidence", "J09_gate_evidence", "J10_secrets_in_logs"]) {
      expect(res.stdout, id).toContain(id);
    }
    expect(res.stdout.match(/^ {2}J\d\d_/gm)).toHaveLength(11);
    const traced = run({ args: ["-x"] });
    expect(traced.status).toBe(2);
    expect(traced.stderr).toContain("nekter å kjøre med sporing");
    expect(traced.calls).toBe("");
    expect(traced.text).not.toMatch(/^J\d\d_/m);
  });

  it("MÅLER KUN: ingen omstart, stopp, oppstart eller skriving mot stacken; databasen får kun SELECT; docker exec kun mot postgres og api; ingen .env leses", () => {
    const res = run();
    expect(res.status, res.text).toBe(0);
    const lines = res.calls.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(20);
    for (const l of lines) {
      expect(l, l).not.toMatch(/\b(restart|stop|start|up|down|kill|rm|pull|run|cp|create|build|pause|unpause|scale)\b(?! -[a-z])/);
      if (l.includes("exec -T")) expect(l, l).toMatch(/exec -T (postgres|api) /);
    }
    const sql = lines.filter((l) => l.includes("exec -T postgres")).map((l) => l.slice(l.indexOf(" _ ") + 3));
    expect(sql.length).toBeGreaterThan(15);
    for (const s of sql) {
      expect(s, s).toMatch(/^SELECT /);
      expect(s, s).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|VACUUM)\b/i);
    }
    const code = SRC.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/(?<![A-Za-z])\.env(?![.A-Za-z_])/); // en .env-fil (process.env i JS-uttrekkene er miljøet INNE i api-containeren, ikke vertens .env)
    expect(code).not.toMatch(/\bdocker(?: compose)? (?:restart|stop|start|up|down|kill|rm)\b|\bdc (?:restart|stop|start|up|down|kill|rm)\b/);
    expect(code).toContain("dc exec -T");
    expect(LATENCY_JS).not.toMatch(/\b(POST|PUT|PATCH|DELETE)\b|method/i);
    expect(LATENCY_JS).toContain("http.get");
  });

  it("alt grønt: exit 0, evidensfil skrevet, INFO for målingene og PASS for tilstandssjekkene; J07 er UNKNOWN uten benchmark (aldri PASS)", () => {
    const res = run();
    expect(res.status, res.text).toBe(0);
    for (const id of ["J01_service_health", "J09_gate_evidence", "J10_secrets_in_logs"]) expect(statusOf(res, id), id).toBe("PASS");
    for (const id of ["J00_code_version", "J02_api_latency", "J03_windows_24h_7d", "J04_cost_7d_30d", "J05_reminder_like", "J06_crm_scope", "J08_recovery_evidence"]) expect(statusOf(res, id), id).toBe("INFO");
    expect(statusOf(res, "J07_voice")).toBe("UNKNOWN");
    expect(res.text).toMatch(/Sammendrag: PASS=3 WARN=0 UNKNOWN=1 FAIL=0 INFO=7/);
    const files = readdirSync(res.outDir).filter((f) => f.startsWith("nas-jx-baseline-"));
    expect(files).toHaveLength(1);
    const evidence = evidenceOf(res);
    expect(evidence).toContain("# JX-0 NAS-baseline");
    expect(evidence).toContain("Ingen RPO/RTO-målverdi er påstått");
    expect(evidence).toMatch(/Sammendrag: PASS=3 WARN=0 UNKNOWN=1 FAIL=0 INFO=7/);
  });
});

describe("meta-vakt", () => {
  it("ingen av de seks vaktede testfilene har en deaktivert eller betinget test (de vokter hverandre)", () => {
    expect(guardedSkipFindings(ROOT)).toEqual([]);
  });
});

describe("J00 kodeversjon", () => {
  it("lokale endringer gir WARN, ren katalog gir INFO med sha, og en katalog uten git gir UNKNOWN", () => {
    expect(statusOf(run({ env: { JARVIS_ACCEPTANCE_GIT_ROOT: tempRepo({ dirty: true }) } }), "J00_code_version")).toBe("WARN");
    const clean = run({ env: { JARVIS_ACCEPTANCE_GIT_ROOT: tempRepo() } });
    expect(rowOf(clean.text, "J00_code_version")).toContain("INFO");
    expect(rowOf(clean.text, "J00_code_version")).toContain("ren arbeidskatalog");
    expect(statusOf(run({ env: { JARVIS_ACCEPTANCE_GIT_ROOT: mkdtempSync(join(tmpdir(), "jx-nogit-")) } }), "J00_code_version")).toBe("UNKNOWN");
  });
  it("sha-en renses til kun 0-9a-f og maks 12 tegn selv om git skriver noe annet: ingen fri tekst fra git når utdataene, og en verdi uten et eneste heksadesimalt tegn gir UNKNOWN", () => {
    const word = ["zz", "plantet", "zz"].join("");
    const res = run({ overrides: { fakeSha: `${word}-ghijklmnop deadbeef00112233445566` }, env: { JARVIS_ACCEPTANCE_GIT_ROOT: tempRepo() } });
    expect(rowOf(res.text, "J00_code_version")).toMatch(/INFO\s+aedeadbeef00 \(ren arbeidskatalog\)/);
    expect(res.text).not.toContain(word);
    expect(evidenceOf(res)).not.toContain(word);
    const none = run({ overrides: { fakeSha: "ghijklmnop-xyz" }, env: { JARVIS_ACCEPTANCE_GIT_ROOT: tempRepo() } });
    expect(statusOf(none, "J00_code_version")).toBe("UNKNOWN");
    expect(rowOf(none.text, "J00_code_version")).not.toContain("ghijklmnop");
  });
});

describe("J01 oppetid, omstarter, helse og restart-policy per compose-tjeneste", () => {
  const j01 = (over, hours) => run({ overrides: { inspect: inspectRows(over, hours) } });
  it("friske tjenester gir PASS med oppetid, omstartstall og policy per tjeneste; ettskudds-tjenestene (migrate, db-bootstrap) telles ikke; manglende helsesjekk oppgis som en opplysning", () => {
    const res = j01({}, 30);
    const row = rowOf(res.text, "J01_service_health");
    expect(row).toContain("PASS");
    expect(row).toContain("alle 8 langkjørende tjenester");
    expect(row).toContain("api:running/healthy/opp-30t/omstart-0/unless-stopped");
    expect(row).toContain("uten helsesjekk: langfuse infisical worker");
    expect(row).not.toContain("migrate:");
    expect(row).not.toContain("db-bootstrap:");
  });
  it("en tjeneste som har omstartet seg selv, har svak restart-policy eller står i oppstart gir WARN (aldri PASS)", () => {
    const a = j01({ api: { restarts: "3" } });
    expect(rowOf(a.text, "J01_service_health")).toContain("WARN");
    expect(rowOf(a.text, "J01_service_health")).toContain("omstart-3");
    const b = j01({ worker: { policy: "no" } });
    expect(statusOf(b, "J01_service_health")).toBe("WARN");
    const c = j01({ api: { health: "starting" } });
    expect(statusOf(c, "J01_service_health")).toBe("WARN");
    const d = j01({ api: { policy: "on-failure" } });
    expect(statusOf(d, "J01_service_health")).toBe("WARN");
    expect(a.status).toBe(0);
  });
  it("en tjeneste som ikke kjører, kjører om igjen eller er usunn gir FAIL og exit 1", () => {
    for (const over of [{ api: { state: "exited" } }, { worker: { state: "restarting" } }, { postgres: { health: "unhealthy" } }, { "voice-gateway": { state: "paused" } }, { api: { state: "dead" } }]) {
      const res = j01(over);
      expect(statusOf(res, "J01_service_health"), JSON.stringify(over)).toBe("FAIL");
      expect(res.status).toBe(1);
    }
  });
  it("en compose-tjeneste uten container gir WARN (kan være bevisst avslått), og tomt inspect-svar eller en feilet inspect gir UNKNOWN (aldri PASS)", () => {
    const missing = run({ overrides: { inspect: inspectRows().split("\n").filter((l) => !l.startsWith("browser-gateway|")).join("\n") } });
    expect(statusOf(missing, "J01_service_health")).toBe("WARN");
    expect(rowOf(missing.text, "J01_service_health")).toContain("ingen container: browser-gateway");
    expect(statusOf(run({ overrides: { inspect: "" } }), "J01_service_health")).toBe("UNKNOWN");
    expect(statusOf(run({ overrides: { inspectFails: "1" } }), "J01_service_health")).toBe("UNKNOWN");
    expect(statusOf(run({ overrides: { ids: "" } }), "J01_service_health")).toBe("UNKNOWN");
  });
  it("hver tilstand, helsestatus og restart-policy i de lukkede listene vises som den er (aldri «ukjent»), også tilstandene som gir FAIL (N09)", () => {
    const states = j01({ postgres: { state: "exited" }, api: { state: "restarting" }, worker: { state: "paused" }, "voice-gateway": { state: "created" }, "browser-gateway": { state: "dead" }, langfuse: { state: "removing" } });
    const row = rowOf(states.text, "J01_service_health");
    expect(row).toContain("FAIL");
    for (const part of ["postgres:exited/", "api:restarting/", "worker:paused/", "voice-gateway:created/", "browser-gateway:dead/", "langfuse:removing/", "infisical:running/"]) expect(row, part).toContain(part);
    expect(row).not.toContain("ukjent");
    const health = rowOf(j01({ postgres: { health: "unhealthy" }, api: { health: "starting" }, worker: { health: "none" }, "voice-gateway": { health: "healthy" } }).text, "J01_service_health");
    for (const part of ["postgres:running/unhealthy/", "api:running/starting/", "worker:running/none/", "voice-gateway:running/healthy/"]) expect(health, part).toContain(part);
    const policy = rowOf(j01({ postgres: { policy: "always" }, api: { policy: "no" }, worker: { policy: "on-failure" }, "voice-gateway": { policy: "unless-stopped" } }).text, "J01_service_health");
    for (const [svc, pol] of [["postgres", "always"], ["api", "no"], ["worker", "on-failure"], ["voice-gateway", "unless-stopped"]]) expect(policy, `${svc} ${pol}`).toMatch(new RegExp(`${svc}:[a-z]+/[a-z]+/opp-[^/ ]+/omstart-\\d+/${pol}( |$)`));
    expect(policy).not.toContain("ukjent");
  });
  it("oppetiden regnes fra StartedAt (også uten brøkdel), og en tidsstempel som ikke kan tolkes gir «?» i stedet for en feil", () => {
    expect(rowOf(j01({ api: { started: startedAt(5) } }).text, "J01_service_health")).toContain("api:running/healthy/opp-5t");
    expect(rowOf(j01({ api: { started: `${startedAt(7).slice(0, 19)}Z` } }).text, "J01_service_health")).toContain("api:running/healthy/opp-7t");
    expect(rowOf(j01({ api: { started: "ikke-en-dato" } }).text, "J01_service_health")).toContain("api:running/healthy/opp-?");
  });
  it("kun tjenestenavn fra compose-fila og strengt rensede verdier vises: et tjenestenavn, en tilstand eller en omstartsteller med hemmelighet lekker ikke", () => {
    const rows = [`${FAKE_PWD}|running|healthy|0|unless-stopped|${startedAt(2)}`, inspectRows({ api: { state: FAKE_GH_TOKEN, health: FAKE_BEARER, restarts: FAKE_PWD, policy: FAKE_PWD } })].join("\n");
    const res = run({ overrides: { inspect: rows } });
    expect(res.text).not.toContain(FAKE_PWD);
    expect(res.text).not.toContain(FAKE_GH_TOKEN);
    expect(res.text).not.toContain(FAKE_BEARER);
    expect(evidenceOf(res)).not.toContain(FAKE_PWD);
    expect(rowOf(res.text, "J01_service_health")).toContain("api:ukjent/ukjent/");
    expect(rowOf(res.text, "J01_service_health")).toContain("omstart-?");
    expect(statusOf(res, "J01_service_health")).toBe("FAIL");
  });
});

describe("J02 /live og /ready (N>=20, p50/p95, kun GET, fra api-containeren)", () => {
  it("alle kall ok gir INFO med n, ok, p50 og p95 for begge", () => {
    const row = rowOf(run().text, "J02_api_latency");
    expect(row).toContain("INFO");
    expect(row).toContain("/live n=20 ok=20 p50=3ms p95=9ms");
    expect(row).toContain("/ready n=20 ok=20 p50=4ms p95=12ms");
    expect(row).toContain("kun GET");
  });
  it("noen feilede kall gir WARN, ingen vellykkede /live gir FAIL (exit 1), færre enn 20 målinger eller uleselig svar gir UNKNOWN", () => {
    expect(statusOf(run({ overrides: { latency: "live=n20,ok20,p50=3,p95=9 ready=n20,ok17,p50=4,p95=12" } }), "J02_api_latency")).toBe("WARN");
    expect(statusOf(run({ overrides: { latency: "live=n20,ok19,p50=3,p95=9 ready=n20,ok20,p50=4,p95=12" } }), "J02_api_latency")).toBe("WARN");
    const dead = run({ overrides: { latency: "live=n20,ok0,p50=-1,p95=-1 ready=n20,ok0,p50=-1,p95=-1" } });
    expect(statusOf(dead, "J02_api_latency")).toBe("FAIL");
    expect(dead.status).toBe(1);
    expect(statusOf(run({ overrides: { latency: "live=n10,ok10,p50=3,p95=9 ready=n10,ok10,p50=4,p95=12" } }), "J02_api_latency")).toBe("UNKNOWN");
    for (const bad of ["", "ERR", "noe helt annet", `live=n20,ok20,p50=3,p95=${FAKE_PWD} ready=n20,ok20,p50=4,p95=12`]) {
      const res = run({ overrides: { latency: bad } });
      expect(statusOf(res, "J02_api_latency"), bad).toBe("UNKNOWN");
      expect(res.text).not.toContain(FAKE_PWD);
    }
  });
  it("det EKTE JS-uttrekket kjørt mot en ekte lokal HTTP-tjener: 20 GET per rute, aldri annet enn GET, riktig format, og en død tjener gir ok=0", async () => {
    const server = spawn(process.execPath, ["-e", `const h=require("http");const log=[];const s=h.createServer((q,r)=>{log.push(q.method+" "+q.url);if(q.url==="/__log"){r.end(JSON.stringify(log));return}r.statusCode=q.url==="/ready"?200:200;r.end("ok")});s.listen(0,"127.0.0.1",()=>console.log(s.address().port))`], { stdio: ["ignore", "pipe", "ignore"] });
    const port = await new Promise((res) => server.stdout.once("data", (d) => res(String(d).trim())));
    try {
      const res = run({ overrides: { latencyPort: port } });
      const row = rowOf(res.text, "J02_api_latency");
      expect(row, res.text).toMatch(/INFO\s+\/live n=20 ok=20 p50=\d+ms p95=\d+ms \| \/ready n=20 ok=20 p50=\d+ms p95=\d+ms/);
      const log = JSON.parse(await httpGetText(`http://127.0.0.1:${port}/__log`));
      expect(log.filter((l) => l.startsWith("GET /live"))).toHaveLength(20);
      expect(log.filter((l) => l.startsWith("GET /ready"))).toHaveLength(20);
      expect(log.filter((l) => !l.startsWith("GET ") && !l.includes("__log"))).toEqual([]);
    } finally {
      server.kill();
    }
    const dead = run({ overrides: { latencyPort: "1" } });
    expect(rowOf(dead.text, "J02_api_latency")).toMatch(/FAIL\s+\/live svarte ikke 2xx/);
  });
});

describe("J03 modell-, verktøy- og jobbvinduer, J04 kost, J05 påminnelseslignende, J06 CRM-omfang", () => {
  it("J03: vinduene vises (antall, vellykket, p95) som INFO; p95 -1 skjules", () => {
    const row = rowOf(run().text, "J03_windows_24h_7d");
    expect(row).toContain("INFO");
    expect(row).toContain("modell: 24t n=120 ok=118 p95=850ms | 7d n=900 ok=880 p95=1200ms");
    expect(row).toContain("verktøy: 24t n=30 ok=29 | 7d n=200 ok=190");
    expect(row).toContain("jobber: 24t n=10 ok=10 | 7d n=70 ok=68");
  });
  it("J03: databasen nede, en tom måling, en feilet måling eller et uleselig svar gir UNKNOWN (aldri INFO med tomme tall)", () => {
    expect(statusOf(run({ overrides: { select1: "" } }), "J03_windows_24h_7d")).toBe("UNKNOWN");
    for (const key of ["win_model", "win_tools", "win_tasks"]) {
      for (const bad of ["", "feil", "ok 1|2|3", `ok 1|2|3|4|5|${FAKE_PWD}`]) {
        const res = run({ overrides: { [key]: bad } });
        expect(statusOf(res, "J03_windows_24h_7d"), `${key} ${bad}`).toBe("UNKNOWN");
        expect(rowOf(res.text, "J03_windows_24h_7d")).toContain("ikke målt");
        expect(res.text).not.toContain(FAKE_PWD);
      }
    }
  });
  it("J04: kost per formål (øre) for 7 og 30 døgn; tom kost er INFO «ingen kost»; et formål med hemmelighet telles som «annet» og vises aldri; feil gir UNKNOWN", () => {
    const row = rowOf(run().text, "J04_cost_7d_30d");
    expect(row).toContain("INFO");
    expect(row).toContain("7d: CHAT=5000 BACKGROUND=1200 (sum 6200 øre)");
    expect(row).toContain("30d: CHAT=20000 BACKGROUND=5000 EXTRACT=300 (sum 25300 øre)");
    expect(rowOf(run({ overrides: { cost7: "ok ", cost30: "ok " } }).text, "J04_cost_7d_30d")).toContain("7d: ingen kost");
    const hostile = run({ overrides: { cost7: `ok CHAT:100 ${FAKE_GH_TOKEN}:5 chat:7 ${FAKE_PWD}:9 BACKGROUND:abc` } });
    expect(rowOf(hostile.text, "J04_cost_7d_30d")).toContain("annet=4");
    expect(hostile.text).not.toContain(FAKE_GH_TOKEN);
    expect(hostile.text).not.toContain(FAKE_PWD);
    expect(evidenceOf(hostile)).not.toContain(FAKE_GH_TOKEN);
    for (const bad of [{ cost7: "" }, { cost30: "" }, { select1: "" }]) expect(statusOf(run({ overrides: bad }), "J04_cost_7d_30d"), JSON.stringify(bad)).toBe("UNKNOWN");
  });
  it("J05: oppfølginger, åpne løkker, møteforpliktelser og V2-push per status som INFO; manglende tabeller er INFO «finnes ikke»; databasen nede eller en feilet del gir UNKNOWN", () => {
    const row = rowOf(run().text, "J05_reminder_like");
    expect(row).toContain("INFO");
    expect(row).toContain("oppfølginger: åpne=4 forfalte=1 fullført=20 avlyst=3");
    expect(row).toContain("åpne løkker: åpne=2 løst=9");
    expect(row).toContain("møteforpliktelser: foreslått=1 godtatt=5 avvist=2");
    expect(row).toContain("V2-push siste 30 d: sent=12 failed=1");
    const none = run({ overrides: { tables: { business_followups: "f", business_open_loops: "f", comms_meeting_commitments: "f" } } });
    expect(rowOf(none.text, "J05_reminder_like")).toContain("oppfølginger: tabellen finnes ikke");
    expect(statusOf(none, "J05_reminder_like")).toBe("INFO");
    expect(statusOf(run({ overrides: { select1: "" } }), "J05_reminder_like")).toBe("UNKNOWN");
    for (const key of ["followups", "loops", "meetcommit", "push"]) {
      const res = run({ overrides: { [key]: "" } });
      expect(statusOf(res, "J05_reminder_like"), key).toBe("UNKNOWN");
      expect(rowOf(res.text, "J05_reminder_like"), key).toContain("feilet:");
    }
    expect(rowOf(run({ overrides: { push: "ok " } }).text, "J05_reminder_like")).toContain("V2-push siste 30 d: ingen");
    const hostile = run({ overrides: { push: `ok sent:3 ${FAKE_GH_TOKEN}:9 followup.push_x:1 sent:${FAKE_PWD}` } });
    expect(rowOf(hostile.text, "J05_reminder_like")).toContain("sent=3");
    expect(hostile.text).not.toContain(FAKE_GH_TOKEN);
    expect(hostile.text).not.toContain(FAKE_PWD);
  });
  it("J06: antall per business_*-tabell og endringslogg siste 30 d som INFO; tabell som mangler vises som «finnes-ikke»; en feilet telling gir UNKNOWN", () => {
    const row = rowOf(run().text, "J06_crm_scope");
    expect(row).toContain("INFO");
    for (const part of ["companies=12", "contacts=40", "leads=7", "opportunities=5", "activities=300", "followups=27", "open_loops=11", "scores=12", "churn_assessments=3", "endringslogg-30d=44"]) expect(row, part).toContain(part);
    expect(rowOf(run({ overrides: { tables: { business_scores: "f" } } }).text, "J06_crm_scope")).toContain("scores=finnes-ikke");
    expect(statusOf(run({ overrides: { count_business_leads: "" } }), "J06_crm_scope")).toBe("UNKNOWN");
    expect(statusOf(run({ overrides: { count_business_change_log: `ok ${FAKE_PWD}` } }), "J06_crm_scope")).toBe("UNKNOWN");
    expect(run({ overrides: { count_business_leads: `ok ${FAKE_PWD}` } }).text).not.toContain(FAKE_PWD);
    expect(statusOf(run({ overrides: { select1: "" } }), "J06_crm_scope")).toBe("UNKNOWN");
  });
});

describe("tabell-sjekken har tre utfall (finnes, finnes ikke, feilet): feilet er UNKNOWN og aldri «finnes ikke»", () => {
  const J05_TABLES = ["business_followups", "business_open_loops", "comms_meeting_commitments"];
  const J06_TABLES = ["business_companies", "business_contacts", "business_leads", "business_opportunities", "business_activities", "business_followups", "business_open_loops", "business_scores", "business_churn_assessments", "business_change_log"];
  const NOT_EXIST = /finnes[ -]ikke/;
  it("databasen svarer på SELECT 1 men feiler på alt etter det (strøm- eller nettverksbrudd midt i kjøringen): J05 og J06 er UNKNOWN og påstår aldri at tabellene mangler", () => {
    const res = run({ overrides: { flap: "1" } });
    for (const id of ["J05_reminder_like", "J06_crm_scope"]) {
      expect(statusOf(res, id), id).toBe("UNKNOWN");
      expect(rowOf(res.text, id), id).not.toMatch(NOT_EXIST);
      expect(rowOf(res.text, id), id).toContain("feilet:");
    }
    expect(res.text).not.toMatch(NOT_EXIST);
    expect(evidenceOf(res)).not.toMatch(NOT_EXIST);
    expect(res.status, res.text).toBe(3);
  });
  it("et tomt, uleselig eller uventet svar fra tabell-sjekken er FEILET (UNKNOWN) for hver eneste tabell: kun «f» betyr at tabellen ikke finnes", () => {
    const check = (tbl, bad) => {
      const res = run({ overrides: { tables: { [tbl]: bad } } });
      for (const id of J05_TABLES.includes(tbl) ? ["J05_reminder_like", "J06_crm_scope"] : ["J06_crm_scope"]) {
        if (id === "J06_crm_scope" && !J06_TABLES.includes(tbl)) continue;
        expect(statusOf(res, id), `${id} ${tbl}=${JSON.stringify(bad)}`).toBe("UNKNOWN");
        expect(rowOf(res.text, id), `${id} ${tbl}=${JSON.stringify(bad)}`).not.toMatch(NOT_EXIST);
      }
    };
    // hver eneste tabell med et tomt svar og med en feilmelding fra psql ...
    for (const bad of ["", "ERROR: boom"]) for (const tbl of new Set([...J05_TABLES, ...J06_TABLES])) check(tbl, bad);
    // ... og ett utvalg tabeller med alle de andre uventede svarene (kun «f» er «finnes ikke», kun «t» er «finnes»)
    for (const bad of [" ", "x", "tf", "true", "false", "0", "1", "T", "F"]) for (const tbl of ["business_followups", "business_scores"]) check(tbl, bad);
  });
  it("«f» betyr fortsatt «finnes ikke» (INFO, ikke feilet) og «t» med en feilet telling er fortsatt UNKNOWN: de tre utfallene er atskilt", () => {
    const some = run({ overrides: { tables: { business_followups: "f", business_scores: "f", business_change_log: "f" } } });
    expect(statusOf(some, "J05_reminder_like")).toBe("INFO");
    expect(rowOf(some.text, "J05_reminder_like")).toContain("oppfølginger: tabellen finnes ikke");
    expect(statusOf(some, "J06_crm_scope")).toBe("INFO");
    expect(rowOf(some.text, "J06_crm_scope")).toContain("scores=finnes-ikke");
    expect(rowOf(some.text, "J06_crm_scope")).toContain("endringslogg-30d=finnes-ikke");
    expect(statusOf(run({ overrides: { count_business_leads: "" } }), "J06_crm_scope")).toBe("UNKNOWN");
    expect(statusOf(run({ overrides: { followups: "" } }), "J05_reminder_like")).toBe("UNKNOWN");
    const mixed = run({ overrides: { tables: { business_followups: "f", business_open_loops: "ERROR: boom" } } });
    expect(statusOf(mixed, "J05_reminder_like")).toBe("UNKNOWN");
    expect(rowOf(mixed.text, "J05_reminder_like")).toContain("feilet: åpne-løkker");
    expect(rowOf(mixed.text, "J05_reminder_like")).toContain("oppfølginger: tabellen finnes ikke");
  });
});

describe("J07 tale", () => {
  it("ingen benchmark-evidens gir UNKNOWN (aldri PASS), selv med frisk voice-gateway", () => {
    const row = rowOf(run().text, "J07_voice");
    expect(row).toContain("UNKNOWN");
    expect(row).toContain("voice-gateway: running/healthy");
    expect(row).toContain("D-30 er ikke kjørt");
  });
  it("benchmark med minst 100 prøver og exit 0 gir PASS med relativ sti og kort hash; under 100 gir WARN; en fil med exit ≠ 0 teller ikke", () => {
    const ok = run({ evid: evidenceDir({ benchmarks: [{ samples: 120 }] }) });
    expect(statusOf(ok, "J07_voice")).toBe("PASS");
    expect(rowOf(ok.text, "J07_voice")).toMatch(/benchmark-evidens med 120 prøver: \(utenfor repoet\) \([0-9a-f]{12}\)/);
    const small = run({ evid: evidenceDir({ benchmarks: [{ samples: 40 }] }) });
    expect(statusOf(small, "J07_voice")).toBe("WARN");
    expect(rowOf(small.text, "J07_voice")).toContain("bare 40 prøver");
    const failed = run({ evid: evidenceDir({ benchmarks: [{ samples: 500, exit: 1 }] }) });
    expect(statusOf(failed, "J07_voice")).toBe("UNKNOWN");
    const best = run({ evid: evidenceDir({ benchmarks: [{ samples: 30 }, { samples: 150 }] }) });
    expect(rowOf(best.text, "J07_voice")).toContain("med 150 prøver");
  });
  it("en voice-gateway som ikke kjører eller er usunn gir FAIL (selv med benchmark)", () => {
    const evid = evidenceDir({ benchmarks: [{ samples: 200 }] });
    expect(statusOf(run({ evid, overrides: { inspect: inspectRows({ "voice-gateway": { state: "exited" } }) } }), "J07_voice")).toBe("FAIL");
    expect(statusOf(run({ evid, overrides: { inspect: inspectRows({ "voice-gateway": { health: "unhealthy" } }) } }), "J07_voice")).toBe("FAIL");
  });
  it("manglende voice-gateway-container gir ALDRI PASS (status asserteres, ikke bare tekst): WARN når benchmark-evidensen finnes, UNKNOWN uten, WARN under 100 prøver", () => {
    const noVoice = inspectRows().split("\n").filter((l) => !l.startsWith("voice-gateway|")).join("\n");
    const gone = run({ evid: evidenceDir({ benchmarks: [{ samples: 200 }] }), overrides: { inspect: noVoice } });
    expect(statusOf(gone, "J07_voice")).toBe("WARN");
    expect(rowOf(gone.text, "J07_voice")).toContain("voice-gateway: ikke funnet");
    expect(statusOf(run({ overrides: { inspect: noVoice } }), "J07_voice")).toBe("UNKNOWN");
    expect(statusOf(run({ evid: evidenceDir({ benchmarks: [{ samples: 40 }] }), overrides: { inspect: noVoice } }), "J07_voice")).toBe("WARN");
    expect(gone.stdout).not.toMatch(/J07_voice\s+PASS/);
  });
  it("PASS krever en voice-gateway som kjører og er sunn (eller har ingen helsesjekk): starter, ukjent helse og andre tilstander gir WARN eller FAIL, aldri PASS", () => {
    const evid = evidenceDir({ benchmarks: [{ samples: 200 }] });
    const st = (vg) => statusOf(run({ evid, overrides: { inspect: inspectRows({ "voice-gateway": vg }) } }), "J07_voice");
    expect(st({})).toBe("PASS");
    expect(st({ health: "none" })).toBe("PASS");
    expect(st({ health: "starting" })).toBe("WARN");
    expect(st({ health: FAKE_PWD })).toBe("WARN");
    expect(st({ state: FAKE_PWD })).toBe("FAIL");
    expect(st({ state: "restarting" })).toBe("FAIL");
  });
});

describe("J08 pgvector, sporing, off-site og backup-RPO/RTO: faktiske tall, ingen påstått mål", () => {
  it("friskt: INFO med faktiske tall for RPO (alder på siste sett) og RTO (varighet på restore-verifisering), pgvector-versjon og sporing; teksten påstår ingen målverdi", () => {
    const row = rowOf(run().text, "J08_recovery_evidence");
    expect(row).toContain("INFO");
    expect(row).toContain("siste sett 3t gammelt = faktisk RPO nå");
    expect(row).toContain("varte 120s = faktisk RTO for restore");
    expect(row).toContain("pgvector: 0.8.0");
    expect(row).toContain("sporing (langfuse): running");
    expect(row).toContain("ingen målverdi er påstått");
    expect(row).not.toMatch(/\b(mål er|innfridd|oppfylt|godkjent)\b/i);
  });
  it("tilstandskoder: failing/failed gir FAIL, never/never_run/not_configured/pending gir WARN, ukjent kode gir UNKNOWN; NOFILE er INFO; ERR og tomt er UNKNOWN", () => {
    const st = (recovery) => statusOf(run({ overrides: { recovery } }), "J08_recovery_evidence");
    expect(st(RECOVERY_OK.replace("offsite=ok", "offsite=failed"))).toBe("FAIL");
    expect(st(RECOVERY_OK.replace("backup=ok", "backup=failing"))).toBe("FAIL");
    expect(st(RECOVERY_OK.replace("restore=ok", "restore=never_run"))).toBe("WARN");
    expect(st(RECOVERY_OK.replace("offsite=ok", "offsite=not_configured"))).toBe("WARN");
    expect(st(RECOVERY_OK.replace("backup=ok", "backup=never"))).toBe("WARN");
    expect(st(RECOVERY_OK.replace("offsite=ok", "offsite=pending"))).toBe("WARN");
    expect(st(RECOVERY_OK.replace("offsite=ok", "offsite=bogus"))).toBe("UNKNOWN");
    expect(st(RECOVERY_OK.replace("offsite=ok", "offsite=failed").replace("backup=ok", "backup=never"))).toBe("FAIL");
    expect(st("NOFILE")).toBe("INFO");
    expect(st("ERR")).toBe("UNKNOWN");
    expect(st("")).toBe("UNKNOWN");
    expect(st("noe helt annet")).toBe("UNKNOWN");
    expect(st(RECOVERY_OK.replace("backup_age_h=3", `backup_age_h=${FAKE_PWD}`))).toBe("UNKNOWN");
    expect(rowOf(run({ overrides: { recovery: "NOFILE" } }).text, "J08_recovery_evidence")).toContain("ingen RPO/RTO-tall finnes");
  });
  it("ukjente tall (-1) vises som «ukjent»; pgvector som mangler gir WARN, og en feilet pgvector-måling gir UNKNOWN (aldri en påstand om at den mangler)", () => {
    const unknownNums = run({ overrides: { recovery: RECOVERY_OK.replace("restore_s=120", "restore_s=-1").replace("backup_age_h=3", "backup_age_h=-1") } });
    expect(rowOf(unknownNums.text, "J08_recovery_evidence")).toContain("siste sett ukjent gammelt");
    expect(rowOf(unknownNums.text, "J08_recovery_evidence")).toContain("varte ukjent =");
    const missing = run({ overrides: { vector: "ok mangler" } });
    expect(statusOf(missing, "J08_recovery_evidence")).toBe("WARN");
    expect(rowOf(missing.text, "J08_recovery_evidence")).toContain("pgvector: mangler");
    const failed = run({ overrides: { vector: "" } });
    expect(rowOf(failed.text, "J08_recovery_evidence")).toContain("pgvector: UNKNOWN");
    expect(statusOf(run({ overrides: { select1: "" } }), "J08_recovery_evidence")).toBe("INFO");
    expect(rowOf(run({ overrides: { select1: "" } }).text, "J08_recovery_evidence")).toContain("pgvector: UNKNOWN");
  });
  it("det EKTE JS-uttrekket leser den EKTE backup-eksporten (ops/backup/lib/state.mjs): skjemaet er bundet til koden, en korrupt eller fiendtlig fil gir ERR/UNKNOWN og slipper ikke tekst gjennom", () => {
    expect(RECOVERY_JS.length).toBeGreaterThan(100);
    const dir = mkdtempSync(join(tmpdir(), "jx-bstat-"));
    const now = new Date();
    const status = emptyStatus();
    status.offsite.state = "ok";
    status.restore_verify.state = "ok";
    status.restore_verify.duration_s = 42;
    const healthy = buildExport(status, { now, intervalMs: 86_400_000, verifyIntervalMs: 7 * 86_400_000, newest: { name: "set-1", createdAt: new Date(now.getTime() - 5 * 3_600_000).toISOString(), sizeBytes: 10 }, setsOnDisk: 1 });
    writeFileSync(join(dir, "healthy.json"), JSON.stringify(healthy));
    writeFileSync(join(dir, "corrupt.json"), "{ ikke json");
    writeFileSync(join(dir, "hostile.json"), JSON.stringify({ backup: { state: `ok\nINJISERT ${FAKE_GH_TOKEN}` }, restore_verify: { state: { a: 1 }, duration_s: FAKE_PWD }, offsite: { state: "ok" } }));
    const viaGate = (file) => run({ overrides: { recoveryFile: join(dir, file) } });
    const good = rowOf(viaGate("healthy.json").text, "J08_recovery_evidence");
    expect(good).toMatch(/siste sett [45]t gammelt/);
    expect(good).toContain("varte 42s");
    expect(good).toContain("backup=ok");
    expect(statusOf(viaGate("corrupt.json"), "J08_recovery_evidence")).toBe("UNKNOWN");
    const hostile = viaGate("hostile.json");
    expect(hostile.text).not.toContain(FAKE_GH_TOKEN);
    expect(hostile.text).not.toContain("INJISERT");
    expect(hostile.text).not.toContain(FAKE_PWD);
    expect(hostile.text).not.toContain("ghp_");
    expect(rowOf(hostile.text, "J08_recovery_evidence")).toContain("backup=ukjent");
  });
});

describe("J09 siste HF1/HF2-gate-evidens", () => {
  it("fersk evidens (≤ 7 d) gir PASS med relativ sti og kort hash; eldre gir WARN; ingen gir WARN; en dato i fremtiden gir UNKNOWN", () => {
    const fresh = run({ evid: evidenceDir({ gateDaysAgo: 2 }) });
    expect(statusOf(fresh, "J09_gate_evidence")).toBe("PASS");
    expect(rowOf(fresh.text, "J09_gate_evidence")).toMatch(/2 d gammel: \(utenfor repoet\) \([0-9a-f]{12}\)/);
    expect(statusOf(run({ evid: evidenceDir({ gateDaysAgo: 7 }) }), "J09_gate_evidence")).toBe("PASS");
    const old = run({ evid: evidenceDir({ gateDaysAgo: 10 }) });
    expect(statusOf(old, "J09_gate_evidence")).toBe("WARN");
    expect(rowOf(old.text, "J09_gate_evidence")).toContain("over 7 d");
    expect(statusOf(run({ evid: evidenceDir({ gateDaysAgo: null }) }), "J09_gate_evidence")).toBe("WARN");
    expect(statusOf(run({ evid: evidenceDir({ gateDaysAgo: -3 }) }), "J09_gate_evidence")).toBe("UNKNOWN");
  });
  it("den NYESTE evidensen velges (også fra utdatamappen), og innholdet i filen vises aldri (kun sti og hash)", () => {
    const evid = evidenceDir({ gateDaysAgo: 20 });
    writeFileSync(join(evid, `${daysAgo(3)}-hf-0-gate.md`), `# Evidens\n\n- **Exit:** 0\n\n${FAKE_GH_TOKEN}\n${FAKE_PWD}\n`);
    const res = run({ evid });
    expect(rowOf(res.text, "J09_gate_evidence")).toContain("3 d gammel");
    expect(statusOf(res, "J09_gate_evidence")).toBe("PASS");
    expect(res.text).not.toContain(FAKE_GH_TOKEN);
    expect(res.text).not.toContain(FAKE_PWD);
    const out = mkdtempSync(join(tmpdir(), "jx-out2-"));
    const stamp = new Date(Date.now() - 86_400_000).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    writeFileSync(join(out, `nas-hf1-hf2-gate-${stamp}.md`), "# gate\n\nSammendrag: PASS=7 WARN=1 UNKNOWN=0 FAIL=0 INFO=3\n");
    expect(rowOf(run({ evid: evidenceDir({ gateDaysAgo: 20 }), out }).text, "J09_gate_evidence")).toContain("1 d gammel");
  });
  it("PASS krever at den nyeste evidensfilen sier «Exit: 0» (som J07): Exit ≠ 0 (reviewerens run-j09), manglende exit-linje eller en nyere mislykket fil gir WARN selv om datoen er fersk", () => {
    const failed = run({ evid: evidenceDir({ gateExit: 1 }) });
    expect(statusOf(failed, "J09_gate_evidence")).toBe("WARN");
    expect(rowOf(failed.text, "J09_gate_evidence")).toContain("1 d gammel");
    expect(rowOf(failed.text, "J09_gate_evidence")).toContain("Exit: 0");
    expect(failed.status, failed.text).toBe(0);
    const embedded = run({ evid: evidenceDir({ gateBody: "# Evidens hf-0-gate\n\n- **Exit:** 1\n\nFAIL J12_noe: gate feilet\nSammendrag: PASS=1 FAIL=3\n" }) });
    expect(statusOf(embedded, "J09_gate_evidence")).toBe("WARN");
    const noExit = run({ evid: evidenceDir({ gateBody: "# Evidens\n\nSammendrag: PASS=9 WARN=0 UNKNOWN=0 FAIL=0 INFO=1\n" }) });
    expect(statusOf(noExit, "J09_gate_evidence")).toBe("WARN");
    const wrongLine = run({ evid: evidenceDir({ gateBody: "# Evidens\n\n- **Exit:** 10\n" }) });
    expect(statusOf(wrongLine, "J09_gate_evidence")).toBe("WARN");
    expect(statusOf(run({ evid: evidenceDir({ gateExit: 0 }) }), "J09_gate_evidence")).toBe("PASS");
    const evid = evidenceDir({ gateDaysAgo: 5 });
    writeFileSync(join(evid, `${daysAgo(1)}-hf1-hf2-gate.md`), "# Evidens\n\n- **Exit:** 1\n");
    expect(statusOf(run({ evid }), "J09_gate_evidence")).toBe("WARN");
  });
  it("gatens egen evidensfil (nas-hf1-hf2-gate-<tid>.md i utmappen) teller som bestått kun med «Sammendrag: ... FAIL=0» og minst én PASS", () => {
    const stamp = new Date(Date.now() - 86_400_000).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const withSummary = (body) => {
      const out = mkdtempSync(join(tmpdir(), "jx-out3-"));
      writeFileSync(join(out, `nas-hf1-hf2-gate-${stamp}.md`), `# gate\n\n${body}\n`);
      return statusOf(run({ evid: evidenceDir({ gateDaysAgo: null }), out }), "J09_gate_evidence");
    };
    expect(withSummary("Sammendrag: PASS=7 WARN=1 UNKNOWN=0 FAIL=0 INFO=3")).toBe("PASS");
    expect(withSummary("Sammendrag: PASS=7 WARN=1 UNKNOWN=0 FAIL=2 INFO=3")).toBe("WARN");
    expect(withSummary("Sammendrag: PASS=0 WARN=1 UNKNOWN=0 FAIL=0 INFO=3")).toBe("WARN");
    expect(withSummary("ingen sammendrag her")).toBe("WARN");
  });
});

describe("J10 hemmeligheter i loggene", () => {
  it("hemmelighetsformer gir FAIL med antall per mønster (aldri verdien), exit 1; selve verdien står aldri i utdataene eller evidensfilen", () => {
    const res = run({ overrides: { logs: `{"msg":"x","token":"${FAKE_GH_TOKEN}"}\nAuthorization: ${FAKE_BEARER}\n{"msg":"ok"}` } });
    const row = rowOf(res.text, "J10_secrets_in_logs");
    expect(row).toContain("FAIL");
    expect(row).toContain("github_token=1");
    expect(row).toContain("bearer=1");
    expect(res.status).toBe(1);
    expect(res.text).not.toContain(FAKE_GH_TOKEN);
    expect(evidenceOf(res)).not.toContain(FAKE_GH_TOKEN);
    expect(res.text).not.toContain("b".repeat(40));
  });
  it("«avkortet» gir WARN, krasj i skanneren gir UNKNOWN, ren logg gir PASS, og tomme eller uleselige logger gir UNKNOWN (ikke PASS)", () => {
    expect(statusOf(run({ overrides: { logs: "ren logg\nTRUNCATE_ME" } }), "J10_secrets_in_logs")).toBe("WARN");
    expect(statusOf(run({ overrides: { logs: "ren logg\nCRASH_ME" } }), "J10_secrets_in_logs")).toBe("UNKNOWN");
    expect(statusOf(run(), "J10_secrets_in_logs")).toBe("PASS");
    expect(statusOf(run({ overrides: { logs: "" } }), "J10_secrets_in_logs")).toBe("UNKNOWN");
    expect(statusOf(run({ overrides: { logsFail: "1" } }), "J10_secrets_in_logs")).toBe("UNKNOWN");
  });
  it("uten opptaker faller J10 tilbake til en FORENKLET liste og kan ikke gi PASS; treff på den forenklede listen er fortsatt FAIL", () => {
    const missing = { JARVIS_EVIDENCE_RECORDER: "/finnes/ikke/record-evidence.mjs" };
    const clean = run({ env: missing });
    expect(statusOf(clean, "J10_secrets_in_logs")).toBe("WARN");
    expect(rowOf(clean.text, "J10_secrets_in_logs")).toContain("FORENKLEDE");
    const hit = run({ env: missing, overrides: { logs: `x ${FAKE_GH_TOKEN}` } });
    expect(statusOf(hit, "J10_secrets_in_logs")).toBe("FAIL");
    expect(hit.text).not.toContain(FAKE_GH_TOKEN);
  });
  it("mot den EKTE opptakeren fanges også former den forenklede listen slipper gjennom, uten at verdiene vises", () => {
    expect(existsSync(REAL_RECORDER), "opptakeren finnes i repoet: testen kan ikke hoppes over").toBe(true);
    const basic = `Authorization: Basic ${"dXNlcjpwYXNzd29yZC1zb20tZXI="}`;
    const res = run({ recorder: REAL_RECORDER, overrides: { logs: `${basic}\n{"msg":"ok"}` } });
    expect(rowOf(res.text, "J10_secrets_in_logs")).toContain("FAIL");
    expect(res.text).not.toContain("dXNlcjpwYXNz");
    expect(statusOf(run({ recorder: REAL_RECORDER }), "J10_secrets_in_logs")).toBe("PASS");
  });
});

describe("exit-koder, tomt miljø og lekkasje", () => {
  it("uten docker, eller når docker-daemonen ikke svarer, eller uten compose-fil, stopper porten med exit 2 og skriver ingen sjekkrader", () => {
    const noDocker = run({ env: { JARVIS_DOCKER_BIN: "docker-finnes-ikke-xyz" } });
    expect(noDocker.status).toBe(2);
    expect(noDocker.stderr).toContain("docker finnes ikke");
    expect(noDocker.stdout).not.toContain("J01_service_health");
    const down = run({ overrides: { psFails: "1" } });
    expect(down.status).toBe(2);
    expect(down.stderr).toContain("docker compose svarer ikke");
    expect(down.stdout).not.toContain("J01_service_health");
    const noCompose = run({ env: { JARVIS_COMPOSE_FILE: "/finnes/ikke/docker-compose.yml" } });
    expect(noCompose.status).toBe(2);
    expect(noCompose.stderr).toContain("finner ikke");
    expect(readdirSync(down.outDir)).toEqual([]);
  });
  it("databasen nede og tomme svar: mange UNKNOWN gir exit 3 og en tydelig advarsel; én UNKNOWN blant mange PASS gir fortsatt exit 0", () => {
    const res = run({ overrides: { select1: "", inspect: "", latency: "", recovery: "", logs: "" } });
    expect(res.status, res.text).toBe(3);
    expect(res.stderr).toContain("flere sjekker kunne ikke bekreftes");
    expect(res.stdout).toContain("IKKE bestått");
    for (const id of ["J01_service_health", "J02_api_latency", "J03_windows_24h_7d", "J04_cost_7d_30d", "J05_reminder_like", "J06_crm_scope", "J08_recovery_evidence", "J10_secrets_in_logs"]) {
      expect(statusOf(res, id), id).toMatch(/UNKNOWN|INFO/);
      expect(statusOf(res, id), id).not.toBe("PASS");
    }
    expect(res.text).not.toContain("ikke utrullet");
    const fine = run({ overrides: { latency: "" } });
    expect(statusOf(fine, "J02_api_latency")).toBe("UNKNOWN");
    expect(fine.status, fine.text).toBe(0);
    expect(fine.stderr).not.toContain("kunne ikke bekreftes");
  });
  // Reglene (identiske i skriptets hodekommentar og runbook §6): 1 = minst én FAIL; 2 = kan ikke kjøre; 3 = ingen FAIL men ingen PASS ELLER flere UNKNOWN enn PASS; 0 = ingen FAIL, minst én PASS og ikke flere UNKNOWN enn PASS.
  const MISSING_REC = { JARVIS_EVIDENCE_RECORDER: "/finnes/ikke/record-evidence.mjs" }; // J10 blir WARN (aldri PASS uten opptaker)
  const summaryOf = (res) => /Sammendrag: (PASS=\d+ WARN=\d+ UNKNOWN=\d+ FAIL=\d+ INFO=\d+)/.exec(res.stdout)?.[1];
  it("exit 1: minst én FAIL gir exit 1 uansett hvor mange PASS det er", () => {
    const res = run({ overrides: { inspect: inspectRows({ api: { state: "exited" } }) } });
    expect(res.status).toBe(1);
    expect(summaryOf(res)).toMatch(/PASS=2 .* FAIL=1/);
  });
  it("exit 3 grenen «ingen PASS» ALENE: ingen FAIL og ingen UNKNOWN, men heller ingen PASS (alt er INFO eller WARN)", () => {
    const res = run({ evid: evidenceDir({ gateDaysAgo: null, benchmarks: [{ samples: 40 }] }), env: MISSING_REC, overrides: { inspect: inspectRows({ api: { restarts: "3" } }) } });
    expect(summaryOf(res)).toBe("PASS=0 WARN=4 UNKNOWN=0 FAIL=0 INFO=7");
    expect(res.status, res.text).toBe(3);
    expect(res.stderr).toContain("ingen sjekk ble bekreftet som bestått");
  });
  it("exit 3 grenen «flere UNKNOWN enn PASS» (også 1 PASS og 2 UNKNOWN) og grensen: like mange UNKNOWN som PASS gir exit 0", () => {
    const onePass = run({ evid: evidenceDir({ gateDaysAgo: null }), env: MISSING_REC, overrides: { latency: "" } });
    expect(summaryOf(onePass)).toBe("PASS=1 WARN=2 UNKNOWN=2 FAIL=0 INFO=6");
    expect(onePass.status, onePass.text).toBe(3);
    expect(onePass.stderr).toContain("flere sjekker kunne ikke bekreftes");
    const equal = run({ evid: evidenceDir({ gateDaysAgo: null }), overrides: { latency: "" } });
    expect(summaryOf(equal)).toBe("PASS=2 WARN=1 UNKNOWN=2 FAIL=0 INFO=6");
    expect(equal.status, equal.text).toBe(0);
    expect(equal.stderr).not.toContain("kunne ikke bekreftes");
    const more = run({ overrides: { latency: "", select1: "" } });
    expect(Number(/UNKNOWN=(\d+)/.exec(more.stdout)?.[1])).toBeGreaterThan(Number(/PASS=(\d+)/.exec(more.stdout)?.[1]));
    expect(more.status, more.text).toBe(3);
  });
  it("exit 0: ingen FAIL, minst én PASS og færre UNKNOWN enn PASS; ingen PASS og ingen FAIL med mange UNKNOWN gir exit 3", () => {
    const green = run();
    expect(summaryOf(green)).toBe("PASS=3 WARN=0 UNKNOWN=1 FAIL=0 INFO=7");
    expect(green.status).toBe(0);
    const nothing = run({ evid: evidenceDir({ gateDaysAgo: null }), overrides: { inspect: "", logs: "" } });
    expect(nothing.text).toMatch(/PASS=0/);
    expect(nothing.status).toBe(3);
  });
  it("den samme exit-regelen står i skriptets hodekommentar og i runbook §6, ordrett (koden er sannheten: testene over låser den)", () => {
    const header = SRC.split("\n").filter((l) => l.startsWith("#")).join("\n");
    const runbook = readFileSync(join(ROOT, "docs/runbooks/WPJX0_COMPLETION_AUDIT.md"), "utf8");
    for (const [name, text] of [["hodekommentar", header], ["runbook", runbook]]) {
      expect(text, name).toContain("0 = ingen FAIL, minst én PASS og ikke flere UNKNOWN enn PASS");
      expect(text, name).toContain("1 = minst én FAIL");
      expect(text, name).toContain("2 = kan ikke kjøre");
      expect(text, name).toContain("3 = ingen FAIL, men ingen PASS eller flere UNKNOWN enn PASS");
    }
  });
  it("INGEN verdi lekker: hemmeligheter i api-miljø (aldri lest), logger, DB-svar, container-etiketter og evidensfiler står aldri i utdataene eller evidensfilen; .env i arbeidskatalogen leses aldri", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jx-cwd-"));
    writeFileSync(join(cwd, ".env"), `JARVIS_DB_PASSWORD=${FAKE_PWD}\nANTHROPIC_API_KEY=${FAKE_GH_TOKEN}\n`);
    const secrets = [FAKE_GH_TOKEN, FAKE_PWD, FAKE_BEARER, "b".repeat(40)];
    const res = run({
      cwd,
      env: { JARVIS_DB_PASSWORD: FAKE_PWD, ANTHROPIC_API_KEY: FAKE_GH_TOKEN, JARVIS_API_TOKEN: FAKE_BEARER },
      overrides: {
        logs: `{"msg":"x","token":"${FAKE_GH_TOKEN}"}\npassword=${FAKE_PWD}\nAuthorization: ${FAKE_BEARER}`,
        cost7: `ok CHAT:10 ${FAKE_PWD}:1`, cost30: `ok ${FAKE_GH_TOKEN}:2`, push: `ok ${FAKE_PWD}:4`, followups: `ok ${FAKE_PWD}`, vector: `ok ${FAKE_PWD}`,
        inspect: inspectRows({ api: { health: FAKE_PWD } }), latency: `${FAKE_PWD}`, recovery: `${FAKE_BEARER}`
      },
      evid: (() => {
        const d = evidenceDir({ gateDaysAgo: 1 });
        writeFileSync(join(d, `${daysAgo(1)}-hf-0-gate.md`), `- **Exit:** 0\n${FAKE_GH_TOKEN}\n${FAKE_PWD}\n`);
        return d;
      })()
    });
    for (const s of secrets) {
      expect(res.text, s.slice(0, 8)).not.toContain(s);
      expect(evidenceOf(res), s.slice(0, 8)).not.toContain(s);
    }
    expect(res.text).not.toMatch(/passwd|passord=|password=/i);
  });
  it("JARVIS_ACCEPTANCE_DRY_RUN er streng: kun 1 er tørrkjøring og kun 0 eller tom er en ekte kjøring; true, yes, 2 og alt annet gir exit 2 uten docker og uten å vise verdien", () => {
    for (const v of ["true", "TRUE", "yes", "on", "2", "1 ", " 1", "01", FAKE_PWD]) {
      const res = run({ env: { JARVIS_ACCEPTANCE_DRY_RUN: v } });
      expect(res.status, JSON.stringify(v)).toBe(2);
      expect(res.stderr, JSON.stringify(v)).toContain("JARVIS_ACCEPTANCE_DRY_RUN");
      expect(res.calls, JSON.stringify(v)).toBe("");
      expect(res.stdout, JSON.stringify(v)).not.toMatch(/^J\d\d_/m);
      expect(res.text).not.toContain(FAKE_PWD);
    }
    const dry = run({ env: { JARVIS_ACCEPTANCE_DRY_RUN: "1" } });
    expect(dry.status).toBe(0);
    expect(dry.calls).toBe("");
    expect(dry.stdout).toContain("TØRRKJØRING");
    for (const v of ["0", ""]) expect(run({ env: { JARVIS_ACCEPTANCE_DRY_RUN: v } }).status, JSON.stringify(v)).toBe(0);
  });
  it("en NY evidensmappe låses (700), en eksisterende røres ikke, en ikke-skrivbar gir en ærlig advarsel (aldri «skrevet»), og pipe-tegn i en detalj ødelegger ikke markdown-tabellen", () => {
    const fresh = join(mkdtempSync(join(tmpdir(), "jx-base-")), "nytt", "ut");
    run({ out: fresh });
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
    const existing = mkdtempSync(join(tmpdir(), "jx-existing-"));
    chmodSync(existing, 0o755);
    run({ out: existing });
    expect(statSync(existing).mode & 0o777).toBe(0o755);
    const bad = run({ out: "/proc/ikke-skrivbar/ut" });
    expect(bad.stderr).toContain("evidensfilen ble IKKE skrevet");
    expect(bad.stdout).not.toContain("Evidens skrevet til");
    expect(existsSync("/proc/ikke-skrivbar")).toBe(false);
    const res = run();
    const row = evidenceOf(res).split("\n").find((l) => l.startsWith("| J01_service_health"));
    expect(row).toBeTruthy();
    expect(row.split("|")).toHaveLength(5);
  });
});

// Fri tekst (gren, bruker/gruppe, absolutte stier, filnavn utenfor repoet, miljøverdier, stderr fra docker/psql) vises aldri: hver kanal fylles med en PLANTET verdi bygget ved kjøring og må være borte fra skjerm og evidensfil.
describe("ingen fri tekst på skjerm eller i evidensfil (plantede verdier)", () => {
  const PLANT = FAKE_PWD;
  const FAKE_USER = ["jx", "bruker", "q7x"].join("");
  const FAKE_GROUP = ["jx", "gruppe", "q7x"].join("");
  const noPlant = (res, extra = []) => {
    for (const s of [PLANT, FAKE_GH_TOKEN, FAKE_USER, FAKE_GROUP, tmpdir(), ...extra]) {
      expect(res.text, s.slice(0, 8)).not.toContain(s);
    }
    const ev = existsSync(res.outDir) ? readdirSync(res.outDir).find((f) => f.startsWith("nas-jx-baseline-")) : undefined;
    if (ev !== undefined) {
      const text = readFileSync(join(res.outDir, ev), "utf8");
      for (const s of [PLANT, FAKE_GH_TOKEN, FAKE_USER, FAKE_GROUP, tmpdir(), ...extra]) expect(text, s.slice(0, 8)).not.toContain(s);
    }
  };
  it("gren: et branch-navn med plantet verdi vises aldri (J00 viser kun kort sha og om katalogen er ren)", () => {
    const res = run({ env: { JARVIS_ACCEPTANCE_GIT_ROOT: tempRepo({ branch: `feature/${PLANT}` }) } });
    noPlant(res, ["feature/"]);
    const row = rowOf(res.text, "J00_code_version");
    expect(row).toMatch(/INFO\s+[0-9a-f]{7,12} \(ren arbeidskatalog\)/);
    const dirty = rowOf(run({ env: { JARVIS_ACCEPTANCE_GIT_ROOT: tempRepo({ branch: `feature/${PLANT}`, dirty: true }) } }).text, "J00_code_version");
    expect(dirty).toMatch(/WARN\s+[0-9a-f]{7,12} - arbeidskatalogen har lokale endringer/);
    expect(dirty).not.toContain(PLANT);
  });
  it("filnavn og stier utenfor repoet: evidensmappe, benchmark-filnavn og utdatamappe med plantet verdi vises aldri (verken som absolutt sti eller filnavn)", () => {
    const evid = evidenceDir({ sub: PLANT, benchmarks: [{ samples: 150, nameSuffix: `-${PLANT}` }] });
    const out = join(mkdtempSync(join(tmpdir(), "jx-outp-")), PLANT);
    const res = run({ evid, out });
    expect(statusOf(res, "J07_voice")).toBe("PASS");
    expect(statusOf(res, "J09_gate_evidence")).toBe("PASS");
    expect(rowOf(res.text, "J07_voice")).toMatch(/\([0-9a-f]{12}\)/);
    expect(rowOf(res.text, "J09_gate_evidence")).toMatch(/\([0-9a-f]{12}\)/);
    noPlant(res);
    expect(res.stdout).toMatch(/Evidens skrevet til: \S+/);
  });
  it("filer INNE i repoet vises som repo-relative stier (evidensfiler og utdatafil), og en sti med «..» regnes som utenfor repoet", () => {
    const root = mkdtempSync(join(tmpdir(), "jx-fakeroot-"));
    mkdirSync(join(root, "ops/acceptance"), { recursive: true });
    mkdirSync(join(root, "infra/local"), { recursive: true });
    mkdirSync(join(root, "docs/evidence"), { recursive: true });
    copyFileSync(SCRIPT, join(root, "ops/acceptance/nas-jx-baseline.sh"));
    copyFileSync(join(ROOT, "infra/local/docker-compose.yml"), join(root, "infra/local/docker-compose.yml"));
    writeFileSync(join(root, "docs/evidence", `${daysAgo(2)}-hf-0-gate.md`), "# Evidens\n\n- **Exit:** 0\n");
    writeFileSync(join(root, "docs/evidence", `${daysAgo(3)}-voice-benchmark.md`), `# Evidens\n\n- **Exit:** 0\n\n{"samples": 150}\n`);
    const script = join(root, "ops/acceptance/nas-jx-baseline.sh");
    const res = run({ script, env: { JARVIS_ACCEPTANCE_EVIDENCE_DIR: join(root, "docs/evidence"), JARVIS_ACCEPTANCE_OUT_DIR: "" } });
    expect(res.status, res.text).toBe(0);
    expect(rowOf(res.text, "J07_voice")).toMatch(new RegExp(`150 prøver: docs/evidence/${daysAgo(3)}-voice-benchmark\\.md \\([0-9a-f]{12}\\)`));
    expect(rowOf(res.text, "J09_gate_evidence")).toMatch(new RegExp(`2 d gammel: docs/evidence/${daysAgo(2)}-hf-0-gate\\.md \\([0-9a-f]{12}\\)`));
    expect(res.stdout).toMatch(/Evidens skrevet til: ops\/acceptance\/out\/nas-jx-baseline-\d{8}T\d{6}Z\.md\n/);
    expect(res.text).not.toContain(root);
    // en evidensmappe som peker UT av repoet via «..» vises aldri med navn
    mkdirSync(join(root, "docs/ute"), { recursive: true });
    writeFileSync(join(root, "docs/ute", `${daysAgo(1)}-hf-0-gate.md`), "# Evidens\n\n- **Exit:** 0\n");
    const dotdot = run({ script, env: { JARVIS_ACCEPTANCE_EVIDENCE_DIR: `${root}/docs/evidence/../ute`, JARVIS_ACCEPTANCE_OUT_DIR: "" } });
    expect(rowOf(dotdot.text, "J09_gate_evidence")).toContain("1 d gammel: (utenfor repoet)");
  });
  it("advarslene viser aldri OS-bruker, gruppe, stier eller miljøverdier: ikke-skrivbar utmappe, manglende compose-fil og manglende opptaker", () => {
    const bad = run({ out: `/proc/${PLANT}/ut`, overrides: { fakeUser: FAKE_USER, fakeGroup: FAKE_GROUP } });
    expect(bad.stderr).toContain("evidensfilen ble IKKE skrevet");
    expect(bad.stdout).not.toContain("Evidens skrevet til");
    noPlant(bad, ["/proc"]);
    const nocomp = run({ env: { JARVIS_COMPOSE_FILE: `/finnes/ikke/${PLANT}/docker-compose.yml` } });
    expect(nocomp.status).toBe(2);
    expect(nocomp.stderr).toContain("finner ikke");
    noPlant(nocomp, ["/finnes"]);
    const norec = run({ env: { JARVIS_EVIDENCE_RECORDER: `/finnes/ikke/${PLANT}/record-evidence.mjs` } });
    expect(statusOf(norec, "J10_secrets_in_logs")).toBe("WARN");
    noPlant(norec, ["/finnes"]);
  });
  it("stderr fra docker og psql vises aldri (alle kall: inspect, compose ps/logs, exec api og exec postgres)", () => {
    const res = run({ overrides: { allStderr: `ERROR ${PLANT} ${FAKE_GH_TOKEN}` } });
    noPlant(res);
    expect(res.stderr).toBe("");
    const failing = run({ overrides: { allStderr: `ERROR ${PLANT}`, flap: "1", inspectFails: "1", logsFail: "1" } });
    noPlant(failing);
  });
});

describe("psql er skrivebeskyttet og evidensfilen skrives trygt", () => {
  const STAMP = "20261203T101500Z";
  it("hvert eneste kall mot databasen settter default_transaction_read_only=on (dybdeforsvar: alle setninger er SELECT)", () => {
    const res = run();
    const pg = res.calls.split("\n").filter((l) => l.includes("exec -T postgres"));
    expect(pg.length).toBeGreaterThan(15);
    for (const l of pg) expect(l, l.slice(0, 80)).toContain("default_transaction_read_only=on");
  });
  it("evidensfilen har modus 600 og en ny utmappe 700; en andre kjøring i SAMME sekund overskriver ikke den første (unikt filnavn)", () => {
    const out = mkdtempSync(join(tmpdir(), "jx-outs-"));
    const a = run({ out, overrides: { fixedStamp: STAMP } });
    const b = run({ out, overrides: { fixedStamp: STAMP } });
    const files = readdirSync(out).filter((f) => f.startsWith("nas-jx-baseline-")).sort();
    expect(files).toHaveLength(2);
    for (const f of files) {
      expect(f, f).toContain(STAMP);
      expect(statSync(join(out, f)).mode & 0o777, f).toBe(0o600);
      expect(readFileSync(join(out, f), "utf8"), f).toContain("# JX-0 NAS-baseline");
    }
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    expect(a.stdout).not.toBe("");
  });
  it("en forhåndslagt symlink eller fil på det forutsigbare navnet følges og overskrives aldri (reviewerens run-symlink): offerfilen er uendret og evidensen havner i en ny fil", () => {
    const out = mkdtempSync(join(tmpdir(), "jx-outl-"));
    const victimDir = mkdtempSync(join(tmpdir(), "jx-victim-"));
    const victim = join(victimDir, "offer.txt");
    writeFileSync(victim, "OFFER-ORIGINAL");
    const dangling = join(victimDir, "finnes-ikke.txt");
    symlinkSync(victim, join(out, `nas-jx-baseline-${STAMP}.md`));
    symlinkSync(dangling, join(out, `nas-jx-baseline-${STAMP}-1.md`));
    symlinkSync("/dev/null", join(out, `nas-jx-baseline-${STAMP}-2.md`));
    writeFileSync(join(out, `nas-jx-baseline-${STAMP}-3.md`), "EKSISTERENDE-FIL");
    const res = run({ out, overrides: { fixedStamp: STAMP } });
    expect(res.status, res.text).toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("OFFER-ORIGINAL");
    expect(existsSync(dangling)).toBe(false);
    expect(readFileSync(join(out, `nas-jx-baseline-${STAMP}-3.md`), "utf8")).toBe("EKSISTERENDE-FIL");
    const written = readdirSync(out).filter((f) => !lstatSync(join(out, f)).isSymbolicLink() && readFileSync(join(out, f), "utf8").startsWith("# JX-0 NAS-baseline"));
    expect(written).toHaveLength(1);
    expect(res.stdout).toContain("Evidens skrevet til:");
  });
  it("når ALLE kandidatnavn er opptatt, er advarselen ærlig (aldri «skrevet») og ingenting overskrives", () => {
    const out = mkdtempSync(join(tmpdir(), "jx-outf-"));
    const names = [`nas-jx-baseline-${STAMP}.md`, ...Array.from({ length: 60 }, (_, i) => `nas-jx-baseline-${STAMP}-${i + 1}.md`)];
    for (const n of names) writeFileSync(join(out, n), "FYLT");
    const res = run({ out, overrides: { fixedStamp: STAMP } });
    expect(res.stdout).not.toContain("Evidens skrevet til");
    expect(res.stderr).toContain("evidensfilen ble IKKE skrevet");
    for (const n of names) expect(readFileSync(join(out, n), "utf8"), n).toBe("FYLT");
  });
});
