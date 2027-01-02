#!/usr/bin/env node
/**
 * Falsk `docker`/`docker compose` for utførerens flyttester (ingen Docker i testmiljøet). Tilstanden (images, tagger, containere, anvendte migrasjoner, register) ligger i JSON-filen `FAKE_DOCKER_STATE`, slik at
 * utføreren (en ekte prosess) snakker med «daemonen» på samme måte som med ekte docker. Compose-filene i testrepoet er JSON (gyldig YAML). Et bygg gir en image-id som er en hash av byggekonteksten,
 * så innholdet i commiten avgjør oppførselen (f.eks. `apps/api/behaviour.json` gjør api-imaget usunt). Feil injiseres via `state.inject`. Kun for tester; ingenting her kjøres av repoet ellers.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const statePath = process.env.FAKE_DOCKER_STATE;
const load = () => JSON.parse(readFileSync(statePath, "utf8"));
const save = (state) => {
  writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 1));
  renameSync(`${statePath}.tmp`, statePath);
};
const fail = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};
const sha = (text) => createHash("sha256").update(text).digest("hex");
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

function envFile(path) {
  const out = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) out[match[1]] = match[2];
  }
  return out;
}

const interpolate = (text, env) => text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([^}]*))?\}/g, (_, name, op, arg) => {
  const value = env[name];
  if (op === ":-") return value ? value : (arg ?? "");
  if (op === "-") return value !== undefined ? value : (arg ?? "");
  if (op === ":+") return value ? (arg ?? "") : "";
  if (op === "+") return value !== undefined ? (arg ?? "") : "";
  if (op === ":?" || op === "?") {
    if (value === undefined || (op === ":?" && value === "")) fail(`required variable ${name} is missing`);
    return value;
  }
  return value ?? "";
});

/**
 * Som compose: et kort volum gjøres om til lang form, og en relativ kilde for en bind-montering til en absolutt sti (begge visninger). Uinterpolert tolkes en kilde som verken starter med «.» eller «/»
 * (f.eks. et uttrykk) som et navngitt volum.
 */
function longVolume(volume, dir) {
  if (typeof volume !== "string") return volume.type === "bind" && /^\.{1,2}(\/|$)/.test(volume.source) ? { ...volume, source: resolve(dir, volume.source) } : volume;
  const [source, target, mode] = volume.split(/:(?![^{}]*\})/);
  if (target === undefined) return volume;
  const bind = source.startsWith(".") || source.startsWith("/");
  return { type: bind ? "bind" : "volume", source: bind ? resolve(dir, source) : source, target, ...(mode === "ro" ? { read_only: true } : {}) };
}

/** `resolve: false` etterligner `config --no-interpolate`: uttrykkene står igjen og `env_file` beholdes som egen liste (slås IKKE inn i `environment`). */
function model(files, envPath, projectArg, { resolve: resolved = true } = {}) {
  const env = { ...envFile(envPath), ...process.env };
  let merged = null;
  for (const file of files) {
    if (!existsSync(file)) fail(`no such compose file: ${file}`);
    const doc = JSON.parse(readFileSync(file, "utf8"));
    if (merged === null) merged = doc;
    else for (const [name, service] of Object.entries(doc.services ?? {})) merged.services[name] = { ...merged.services[name], ...service };
  }
  const dir = dirname(resolve(files[0]));
  const name = projectArg ?? env.COMPOSE_PROJECT_NAME ?? merged.name ?? basename(dir);
  const deep = (v) => (Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : typeof v === "string" && resolved ? interpolate(v, env) : v);
  const services = deep(merged.services);
  for (const service of Object.values(services)) {
    if (service.volumes) service.volumes = service.volumes.map((volume) => longVolume(volume, dir));
    if (service.build) service.build = { ...service.build, context: resolve(dir, service.build.context) };
    if (!service.env_file) continue;
    const paths = [service.env_file].flat().map((p) => resolve(dir, typeof p === "string" ? p : p.path));
    if (!resolved) {
      service.env_file = paths.map((path) => ({ path, required: true }));
      continue;
    }
    // Som compose: filene slås inn i `environment` (eksplisitte verdier vinner) og `env_file` forsvinner.
    const fromFiles = {};
    for (const path of paths) {
      if (!existsSync(path)) fail(`env file not found: ${path}`);
      Object.assign(fromFiles, deep(envFile(path)));
    }
    service.environment = { ...fromFiles, ...(service.environment ?? {}) };
    delete service.env_file;
  }
  // Som compose: `configs`/`secrets` er med i rendringen bare når de finnes.
  const optional = Object.fromEntries(["configs", "secrets"].filter((key) => merged[key] !== undefined).map((key) => [key, deep(merged[key])]));
  return { name, services, networks: deep(merged.networks ?? {}), volumes: deep(merged.volumes ?? {}), ...optional, files: files.map((f) => resolve(f)) };
}

function contextFiles(root, dir = root, ignored = []) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if ([".git", "node_modules", "docs", "var"].includes(entry.name) || entry.name.endsWith(".md") || entry.name.startsWith(".env")) continue;
    const path = join(dir, entry.name);
    // `context_ignores`: filer utenfor imaget (som `.dockerignore`/Dockerfilens COPY-liste), så samme image-id kan komme fra ulike commiter (klassisk image-store).
    if (ignored.includes(relative(root, path))) continue;
    if (entry.isDirectory()) out.push(...contextFiles(root, path, ignored));
    else out.push(`${relative(root, path)}:${sha(readFileSync(path))}`);
  }
  return out;
}

const imageRef = (m, service) => m.services[service]?.image ?? `${m.name}-${service}`;
/** En referanse kan også være image-id-en selv (`image: sha256:…`). */
const imageOf = (state, ref) => (state.records[ref] ? ref : state.images[ref]);

function build(state, m, services) {
  for (const name of services) {
    const service = m.services[name];
    if (!service?.build) fail(`service ${name} has no build section`);
    const context = service.build.context;
    // Personlighetsfilen kan også styre oppførselen (`fake_behaviour`): en utgivelse av kun den er E1 og kan dermed rulles ut av utføreren.
    const behaviour = { ...(readJson(join(context, "apps", "api", "behaviour.json")) ?? {}), ...(readJson(join(context, "config", "charlie-personality.json"))?.fake_behaviour ?? {}) };
    process.stdout.write(`#1 [${name}] building from ${service.build.dockerfile}\n`);
    if (behaviour.build_fails === true || state.inject.build_fails === name) fail(`fake build of ${name} failed`);
    // Registeret endres mens bygget går (f.eks. eieren merker gjeldende LKG som tilbakerullet fra et annet skall).
    if (state.inject.rolled_back_on_build !== undefined) {
      state.register.rolled_back.push(state.inject.rolled_back_on_build);
      delete state.inject.rolled_back_on_build;
      save(state);
    }
    if (state.inject.sigint_parent_on_build === true) {
      delete state.inject.sigint_parent_on_build;
      save(state);
      process.kill(process.ppid, "SIGINT");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
    }
    const id = `sha256:${sha(JSON.stringify([name, service.build.dockerfile, contextFiles(context, context, state.inject.context_ignores ?? [])]))}`;
    const migrationsDir = join(context, "modules", "core", "src", "db", "migrations");
    state.records[id] = { service: name, behaviour, migrations: existsSync(migrationsDir) ? readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort() : [] };
    state.images[imageRef(m, name)] = id;
  }
}

/** «Full disk»: journalfilen blir en mappe, så neste skriving feiler (også som root). `when`: «migrate» eller «health» (første helsesjekk etter `up`). */
function breakJournal(state, when) {
  if (state.inject.break_journal?.when !== when) return;
  const { path } = state.inject.break_journal;
  delete state.inject.break_journal;
  save(state);
  rmSync(path, { force: true });
  mkdirSync(path);
}

function up(state, m, services) {
  if (state.inject.break_journal?.when === "health") state.upped = true;
  if (state.inject.lkg_tag_fails === "after_up") state.inject.lkg_tag_fails = "always";
  if (state.inject.fail_up_times > 0) {
    state.inject.fail_up_times -= 1;
    save(state);
    fail("fake up failed");
  }
  let started = 0;
  for (const name of services) {
    if (state.inject.fail_up_after === started) {
      delete state.inject.fail_up_after;
      save(state);
      fail(`fake up failed after ${started} services`);
    }
    const image = imageOf(state, imageRef(m, name)) ?? (m.services[name].build ? null : `sha256:${sha(imageRef(m, name))}`);
    if (!image) fail(`no image for ${name}`);
    const behaviour = state.records[image]?.behaviour ?? {};
    const health = m.services[name].healthcheck ? (behaviour.health?.[name] ?? "healthy") : "none";
    const crashing = (behaviour.crashloop ?? []).includes(name);
    const flapping = (behaviour.flapping ?? []).includes(name);
    const oneoffs = state.inject.keep_oneoff === true ? (state.containers[name] ?? []).filter((c) => c.oneoff) : [];
    // `stale_container`: `up` later som om alt gikk bra, men containeren til denne tjenesten står på det gamle imaget.
    if (state.inject.stale_container !== name) state.containers[name] = [{ id: randomBytes(32).toString("hex"), image, status: "running", health, restarts: 0, crashing, flapping, configFiles: m.files.join(",") }, ...oneoffs];
    started += 1;
    if (state.inject.kill_parent_after === started) {
      delete state.inject.kill_parent_after;
      save(state);
      process.kill(process.ppid, "SIGKILL");
      process.exit(0);
    }
    if (state.inject.sigint_parent_after === started) {
      delete state.inject.sigint_parent_after;
      save(state);
      process.kill(process.ppid, state.inject.parent_signal ?? "SIGINT");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}

/** Minimal registerattrapp med samme utskriftsform som `release-cli.ts` (den ekte CLI-en brukes i `ev8b-release-exec-flow-db.test.ts`). */
function fakeRegister(state, args) {
  const register = state.register;
  const flag = (name) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
  const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
  const refuse = (reason) => fail(`avslått: ${reason}`, 3);
  const rolledBack = (sha_) => register.rolled_back.includes(sha_);
  const lkgFor = (excluded) => {
    const found = [...register.manifests].reverse().find((m) => m.lkg && m.git_sha !== excluded && !rolledBack(m.git_sha));
    return found ? { release_id: found.release_id, git_sha: found.git_sha, images: found.images, config_hash: found.config_hash, migration_head: found.migration_head, recorded_at: "2027-01-01T00:00:00.000Z", attested_only: found.release_id === null, manual_baseline: false } : null;
  };
  const release = () => {
    const id = flag("release");
    const found = register.releases[id];
    if (!found) refuse("release_unknown");
    return found;
  };
  // `crashed`: CLI-en kommer aldri i gang (containeren starter ikke), så heller ikke `--confirm` blir sett på.
  if (register.crashed === true) fail("fake container start failure", 1);
  // Samme rekkefølge og exit-koder som den ekte CLI-en: ugyldig flagg (2), avslått av flagget (3), så feil `--confirm` før noe leses (2).
  if (!["", "off", "on"].includes(register.flag)) fail("ugyldig verdi for JARVIS_EV_RELEASE_PLANE («on», «off», eller usatt/tom = av): release_plane_flag_invalid", 2);
  const command = args[0] === "record" ? `record ${args[1]}` : args[0];
  if (command !== "lkg" && register.flag !== "on") fail("utgivelsesplanet er av (JARVIS_EV_RELEASE_PLANE er ikke «on»): release_plane_off", 3);
  if (flag("confirm") !== undefined && flag("confirm") !== register.tenant) fail("--confirm må være nøyaktig den konfigurerte tenant-id-en (ingenting er gjort): release_confirm_mismatch", 2);
  if (register.unavailable === true) fail("feil: Error (meldingen gjengis ikke)", 3);
  if (command === "lkg") {
    const r = flag("release") ? release() : null;
    out({ msg: "release_lkg", release: r ? { release_id: r.release_id, git_sha: r.git_sha, stage: r.stage } : null, chain_ok: register.chain_ok, lkg: lkgFor(r?.git_sha ?? null) });
    return;
  }
  const gate = (r, stage, extra) => {
    const reasons = [...extra];
    if (r.stage !== stage) reasons.push("deploy_stage_not_authorized");
    if (rolledBack(r.git_sha)) reasons.push("release_rolled_back");
    return reasons;
  };
  if (command === "preflight" || command === "record deploy") {
    const r = release();
    const stage = flag("stage");
    const recording = command === "record deploy";
    if (recording && flag("confirm") !== register.tenant) fail("--confirm må være nøyaktig den konfigurerte tenant-id-en", 2);
    // Det den ekte CLI-en får: diffen mot LKG på stdin og LKG-en den ble regnet mot (klassifiseringen prøves mot den ekte CLI-en).
    if (args.includes("--diff-stdin")) (register.inputs ??= []).push({ command, expectLkg: flag("expect-lkg"), diff: readFileSync(0, "utf8") });
    // `preflight_deny_from`: fra og med sjekk nummer N sier forhåndssjekken nei (f.eks. frys som inntrer mens det bygges).
    if (!recording) register.preflights = (register.preflights ?? 0) + 1;
    const denied = !recording && register.preflights >= (state.inject.preflight_deny_from ?? Infinity) ? ["freeze:kill_switch_active"] : [];
    const reasons = gate(r, stage, [...denied, ...(recording ? register.deny_gate : register.deny_preflight)]);
    // Som den ekte porten: LKG-en diffen ble regnet mot må fortsatt være registerets.
    const current = lkgFor(r.git_sha);
    if (flag("expect-lkg") !== undefined && current !== null && current.git_sha !== flag("expect-lkg")) reasons.push("lkg_changed_since_preflight");
    const allowed = reasons.length === 0;
    if (recording) register.events.push({ type: allowed ? "deploy" : "refused", release_id: r.release_id, stage, reasons });
    // Avbrudd mens porten svarer: utføreren får signalet før den har lest svaret.
    if (recording && state.inject.sigint_on_gate === true) {
      delete state.inject.sigint_on_gate;
      save(state);
      process.kill(process.ppid, "SIGINT");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
    // `gate_override` tvinger frem et avvikende portsvar (f.eks. tillatt, men ikke registrert).
    out({ msg: recording ? "release_deploy_gate" : "release_preflight", release_id: r.release_id, git_sha: r.git_sha, change_class: r.change_class, kind: "config", release_stage: r.stage, deploy_stage: stage, allowed, reasons, lkg: lkgFor(r.git_sha), budget: null, ...(recording ? { recorded: allowed, ...state.inject.gate_override } : {}) });
    save(state);
    if (!allowed) process.exit(3);
    return;
  }
  if (command === "record manifest") {
    if (flag("confirm") !== register.tenant) fail("--confirm må være nøyaktig den konfigurerte tenant-id-en", 2);
    const body = JSON.parse(readFileSync(0, "utf8"));
    const manifest = { release_id: flag("release") ?? null, git_sha: flag("sha"), health: flag("health"), lkg: args.includes("--lkg"), ...body };
    if (register.fail_record_manifest === true) fail("feil: Error (meldingen gjengis ikke)", 3);
    if (manifest.lkg && manifest.release_id === null && !args.includes("--manual-baseline") && lkgFor(null) && lkgFor(null).git_sha !== manifest.git_sha) refuse("lkg_manual_baseline_required");
    register.manifests.push(manifest);
    register.events.push({ type: "manifest", release_id: manifest.release_id, health: manifest.health, lkg: manifest.lkg });
    process.stdout.write(`registrert: manifest ${register.manifests.length}\n`);
    save(state);
    return;
  }
  if (command === "record rollback") {
    if (register.fail_record_rollback === true) fail("feil: Error (meldingen gjengis ikke)", 3);
    const r = release();
    register.rolled_back.push(r.git_sha);
    register.events.push({ type: "rollback", release_id: r.release_id, reason: flag("reason") });
    process.stdout.write("registrert: tilbakerulling\n");
    save(state);
    return;
  }
  fail("bruksfeil: ukjent kommando", 2);
}

function run(state, m, rest) {
  const options = rest.filter((a) => a === "--rm" || a === "--no-deps" || a === "-T");
  const [serviceName, ...command] = rest.slice(options.length);
  const service = m.services[serviceName];
  if (!service) fail(`no such service: ${serviceName}`);
  let image = imageOf(state, imageRef(m, serviceName));
  // Som compose: `run` BYGGER et manglende image fra oppsettet (her telles det, så testene kan se at utføreren aldri utløser det).
  if (!image && service.build) {
    state.implicitBuilds = [...(state.implicitBuilds ?? []), imageRef(m, serviceName)];
    build(state, m, [serviceName]);
    image = imageOf(state, imageRef(m, serviceName));
  }
  if (!image) fail(`no such image: ${imageRef(m, serviceName)}`);
  const record = state.records[image];
  const text = command.join(" ");
  if (text.includes("release-main.ts")) {
    const args = command.slice(command.findIndex((a) => a.endsWith("release-main.ts")) + 1);
    state.registerCalls.push({ args, image, ref: imageRef(m, serviceName), files: m.files });
    save(state);
    const entry = process.env.FAKE_DOCKER_REGISTER_ENTRY;
    if (!entry) return fakeRegister(state, args);
    const child = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", entry, ...args], {
      stdio: "inherit", env: { ...service.environment, PATH: process.env.PATH, HOME: process.env.HOME, EV8B_CONFIG_DIR: process.env.EV8B_CONFIG_DIR ?? "" }
    });
    process.exit(child.status ?? 1);
  }
  if (text.includes("migrate-main.ts")) {
    if (state.inject.plan_unavailable === true) fail("fake plan unavailable");
    // `extra_pending_from`: fra og med plan nummer N rapporteres en ventende migrasjon som ikke finnes i diffen.
    state.plans = (state.plans ?? 0) + 1;
    save(state);
    const extra = state.plans >= (state.inject.extra_pending_from ?? Infinity) ? ["099_hidden.sql"] : [];
    process.stdout.write(`migrate_effective_db_user=postgres\n${JSON.stringify({
      msg: "migration_plan", pending: [...record.migrations.filter((n) => !state.applied.includes(n)), ...extra], applied: record.migrations.filter((n) => state.applied.includes(n)).length,
      checksum_mismatches: state.inject.checksum_mismatch ? [record.migrations[0]] : [], missing_checksum: [], unknown_applied: state.applied.filter((n) => !record.migrations.includes(n)).sort()
    })}\n`);
    return;
  }
  if (command.length !== 0) fail("unexpected run command");
  breakJournal(state, "migrate");
  if (state.inject.migrate_fails === true) fail("fake migration failed");
  state.applied = [...new Set([...state.applied, ...record.migrations])].sort();
  process.stdout.write(`${JSON.stringify({ msg: "migrations_complete" })}\n`);
}

function compose(state, argv) {
  const files = [];
  let project;
  let envPath;
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-")) {
    if (argv[i] === "-f") files.push(argv[++i]);
    else if (argv[i] === "-p") project = argv[++i];
    else if (argv[i] === "--env-file") envPath = argv[++i];
    else fail(`unknown compose option ${argv[i]}`);
    i += 1;
  }
  const [command, ...rest] = argv.slice(i);
  const raw = rest.includes("--no-interpolate");
  const m = model(files, envPath, project, { resolve: !raw });
  if (command === "config") {
    state.configCalls = [...(state.configCalls ?? []), { files: m.files, buildSha: process.env.JARVIS_BUILD_SHA ?? null, raw }];
    // Som compose: tjenester bak en profil er med uinterpolert, men ikke i den ferdig rendrede visningen.
    const services = raw ? m.services : Object.fromEntries(Object.entries(m.services).filter(([, service]) => !service.profiles?.length));
    process.stdout.write(JSON.stringify({ name: m.name, services, networks: m.networks, volumes: m.volumes, configs: m.configs, secrets: m.secrets }));
    return;
  }
  if (command === "build") return build(state, m, rest);
  if (command === "ps") {
    const service = rest.at(-1);
    process.stdout.write((state.containers[service] ?? []).map((c) => `${c.id}\n`).join(""));
    return;
  }
  if (command === "up") return up(state, m, rest.filter((a) => !a.startsWith("-")));
  if (command === "run") return run(state, m, rest);
  fail(`unknown compose command ${command}`);
}

const argv = process.argv.slice(2);
const state = load();
state.log.push(argv);
save(state);

if (argv[0] === "compose") {
  compose(state, argv.slice(1));
  save(state);
} else if (argv[0] === "image" && argv[1] === "inspect") {
  const ref = argv.at(-1);
  // Avbrudd rett etter byggingen (mens utføreren slår opp kandidat-imaget).
  if (state.inject.sigint_on_candidate_inspect === true && ref.includes(":c-")) {
    delete state.inject.sigint_on_candidate_inspect;
    save(state);
    process.kill(process.ppid, "SIGINT");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  const id = state.records[ref] ? ref : state.images[ref];
  if (!id) fail(`No such image: ${ref}`);
  process.stdout.write(`${id}\n`);
} else if (argv[0] === "image" && argv[1] === "tag") {
  const [source, target] = argv.slice(2);
  if (state.inject.lkg_tag_fails === "always" && target.endsWith(":lkg")) fail("fake tag failure");
  const id = state.records[source] ? source : state.images[source];
  if (!id) fail(`No such image: ${source}`);
  state.images[target] = id;
  save(state);
} else if (argv[0] === "inspect") {
  const id = argv.at(-1);
  const container = Object.values(state.containers).flat().find((c) => c.id === id);
  if (!container) fail(`No such container: ${id}`);
  if (state.upped === true) breakJournal(state, "health");
  if (container.crashing) {
    container.restarts += 1;
    container.status = container.restarts % 2 === 0 ? "running" : "restarting";
    save(state);
  }
  // `flapping`: statusen viser alltid «running», men omstartstelleren øker mellom hver lesing.
  if (container.flapping) {
    container.restarts += 1;
    save(state);
  }
  process.stdout.write(`${container.image}|${container.status}|${container.health}|${container.restarts}|0|${container.oneoff ? "True" : "False"}|${container.configFiles}\n`);
} else {
  fail(`unknown docker command ${argv.join(" ")}`);
}
