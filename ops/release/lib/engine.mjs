import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, sep } from "node:path";
import { parseOffsiteConfig } from "../../backup/lib/offsite.mjs";
import { differingParts, newHostVariables, referencedRepoPaths, releasePlaneEnvChanges, reservedImages, serviceChanges } from "./compose-guard.mjs";
import { scanMigrations } from "./migration-scan.mjs";
import { RegisterError } from "./register.mjs";
import { StateError, UNFINISHED_PHASES } from "./state.mjs";

/**
 * WP-EV8 del b (HF2 §15): eierens utfører. Rekkefølgen er alltid: forhåndssjekk (skrivebeskyttet) -> bygg kandidaten under EGNE navn (kjørende tjenester og tagger røres ikke) -> porten registrerer utrullingen
 * atomisk (skriv-før-handling) -> migrasjoner -> bytt -> helsesjekk med frist -> registrer. Feiler noe etter porten, rulles det tilbake til NØYAKTIG siste kjente gode image-id-er og commitens egne compose-filer.
 * Rollback blokkeres aldri av frys eller budsjett. Ingenting her kjøres av api, worker eller en planlagt jobb (`check:containment`).
 *
 * Exit-koder: 0 = ok; 1 = utført (utrulling eller rollback), men ikke registrert; 2 = feil bruk; 3 = avvist, ingenting byttet; 4 = rollback feilet eller uventet feil etter bytte (må fikses for hånd);
 * 5 = utrullingen feilet og er rullet tilbake.
 */
export const EXIT = Object.freeze({ ok: 0, unrecorded: 1, usage: 2, refused: 3, rollbackFailed: 4, rolledBack: 5 });

export class Refusal extends Error {
  constructor(reasons, details = []) {
    super(reasons.join(", "));
    this.name = "Refusal";
    this.reasons = reasons;
    this.details = details;
  }
}

class Failure extends Error {
  constructor(code, detail) {
    super(code);
    this.name = "Failure";
    this.code = code;
    this.detail = detail;
  }
}

export const MIGRATIONS_DIR = "modules/core/src/db/migrations";
const LOCAL_TAG = "localhost/jarvis-release";
/** Filer i infra/local som utrullingen selv tar med (compose, env-generatoren, profilene). Alt annet - også Dockerfiles og seccomp-profiler - krever manuell oppdatering. */
const DEPLOYABLE_INFRA = /^infra\/local\/(?:docker-compose\.yml|service-env\.mjs|profiles\/.+)$/;
const MIGRATE_TIMEOUT_MS = 30 * 60_000;
/** Registerets tak for diffen (`MAX_DIFF_BYTES`). */
const MAX_DIFF_BYTES = 4 * 1024 * 1024;
/** Avslag der innholdet aldri kan rulles ut av utføreren. */
const MANUAL_ONLY = new Set(["declared_class_below_content", "release_plane_change_requires_manual_update", "migrations_require_class_e2"]);
const gateHint = (reasons) => (reasons.some((reason) => MANUAL_ONLY.has(reason)) ? ["innholdet kan ikke rulles ut av utføreren: rull ut for hånd og registrer en ny grunnlinje (runbooken)"] : []);

const short = (sha) => String(sha).slice(0, 12);

const FLAG_ADVICE = "JARVIS_EV_RELEASE_PLANE har en ugyldig verdi (env-filen eller skallmiljøet), og api-et nekter å starte med den: rett den til «on» eller «off»";
/** Verdien containerne ville fått (compose løser env-fil og skall). Alt annet enn «on», «off» og tom stopper api-et ved oppstart (`parseReleasePlaneFlag` i api-et). */
const invalidReleaseFlag = (config) => Object.values(config.services ?? {}).some((service) => ![undefined, null, "", "off", "on"].includes(service.environment?.JARVIS_EV_RELEASE_PLANE));

/** Det rendrede compose-oppsettet i en stabil form (nøkler sortert, roten byttet ut), slik at samme commit og samme env gir samme hash. */
export function canonicalConfig(config, root) {
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    real = root;
  }
  const roots = [...new Set([root, real, root.split(sep).join("/"), real.split(sep).join("/")])].sort((a, b) => b.length - a.length);
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, walk(value[key])]));
    return typeof value === "string" ? roots.reduce((text, prefix) => text.split(prefix).join("<root>"), value) : value;
  };
  return walk(config);
}

/** HMAC (vertslokal salt): hashen skiller oppsett, men kan aldri brukes til å gjette tilbake en hemmelighet fra registeret eller en backup. */
export const configHash = (canonical, salt) => createHmac("sha256", salt).update(JSON.stringify(canonical)).digest("hex");

export function servicesOf(config) {
  const all = Object.keys(config.services).sort();
  const built = all.filter((name) => config.services[name]?.build !== undefined);
  const longRunning = built.filter((name) => (config.services[name].restart ?? "no") !== "no");
  const image = (name) => config.services[name]?.image ?? `${config.name}-${name}`;
  return { all, built, longRunning, image };
}

const pickLkg = (lkg) => ({
  git_sha: lkg.git_sha, release_id: lkg.release_id ?? null, images: lkg.images, config_hash: lkg.config_hash, migration_head: lkg.migration_head, recorded_at: lkg.recorded_at ?? null
});

/** Status for off-site-kopien (kun navn på variabler leses; ingen verdi skrives ut). */
export function offsiteStatus(envFile, env) {
  const vars = {};
  try {
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const match = /^\s*(?:export\s+)?(JARVIS_BACKUP_OFFSITE_[A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
      // Som compose: siterte verdier tas som de står, i usiterte er « #...» en kommentar.
      if (match) vars[match[1]] = /^(["']).*\1$/.test(match[2]) ? match[2].slice(1, -1) : match[2].replace(/(^|\s+)#.*$/, "");
    }
  } catch {
    // ingen env-fil: kun prosessmiljøet
  }
  for (const [name, value] of Object.entries(env)) if (name.startsWith("JARVIS_BACKUP_OFFSITE_") && value !== undefined) vars[name] = value;
  try {
    const config = parseOffsiteConfig(vars);
    return config === null ? "OFFSITE_NOT_CONFIGURED" : `OFFSITE_CONFIGURED (${config.adapter})`;
  } catch {
    return "OFFSITE_CONFIG_INVALID";
  }
}

export function createEngine(deps) {
  const { repoRoot, composeRel, git, docker, register, trusted, state, envFile, env, out, warn, now, sleep, abortSignal, timing } = deps;
  const temporaryDirs = [];
  /** Sant fra det øyeblikket noe KAN være byttet: en uventet feil etter det må aldri meldes som «ingenting byttet». */
  let mayHaveSwitched = false;

  const composeFiles = (root) => composeRel.map((rel) => join(root, ...rel.split("/")));
  const checkout = (project) => ({ files: composeFiles(repoRoot), project });

  /** Eksakt eksport av en commit; i tørrkjøring i en midlertidig mappe som fjernes etterpå. */
  async function exportCommit(sha, temporary) {
    let dir;
    if (temporary) {
      const base = mkdtempSync(join(tmpdir(), "jarvis-release-"));
      temporaryDirs.push(base);
      dir = join(base, "tree");
    } else {
      dir = state.newTreePath(sha);
    }
    await git.exportTree(sha, dir);
    return dir;
  }

  function writeOverride(dir, name, services) {
    const path = join(dir, name);
    writeFileSync(path, `${JSON.stringify({ services })}\n`, { mode: 0o600 });
    return path;
  }

  /** Rendringen med `buildSha` i `JARVIS_BUILD_SHA`. Standard "" (env-uavhengig): hashen i baseline, utrulling og rollback er sammenlignbar. */
  async function render(root, project, buildSha = "") {
    const config = await docker.config({ files: composeFiles(root), project, env: { JARVIS_BUILD_SHA: buildSha } });
    return { config, canonical: canonicalConfig(config, root) };
  }

  /** Uinterpolert: uttrykkene og `env_file` slik commiten skrev dem. */
  async function renderRaw(root, project) {
    return canonicalConfig(await docker.config({ files: composeFiles(root), project, env: { JARVIS_BUILD_SHA: "" } }, { interpolate: false }), root);
  }

  /** Det commiten får endre i compose og filene oppsettet leser (se `compose-guard.mjs`). Begge sider sees med variablene utrullingen bruker, og uinterpolert. */
  async function guardCompose({ lkgSha, head, lkgDir, headDir, project }) {
    const before = await render(lkgDir, project, head);
    const after = await render(headDir, project, head);
    const raw = { before: await renderRaw(lkgDir, project), after: await renderRaw(headDir, project) };
    const views = [[before.canonical, after.canonical], [raw.before, raw.after]];
    const services = servicesOf(after.config);
    const previous = servicesOf(before.config);
    // Også de LANGTKJØRENDE: en tjeneste som går til `restart: "no"` ville verken bli byttet eller helsesjekket.
    if (["all", "built", "longRunning"].some((set) => JSON.stringify(services[set]) !== JSON.stringify(previous[set]))) {
      throw new Refusal(["service_set_changed"], ["tjenestene i compose (eller hvilke som kjører hele tiden) er endret siden LKG: rull ut for hånd og registrer en ny grunnlinje"]);
    }
    const refuseIf = (reason, details) => {
      if (details.length > 0) throw new Refusal([reason], details);
    };
    refuseIf("infra_change_requires_manual_update", differingParts(views));
    refuseIf("reserved_image_reference", reservedImages([after.canonical, raw.after]));
    refuseIf("privilege_change_requires_manual_update", serviceChanges(views, services.built));
    refuseIf("release_plane_change_requires_manual_update", releasePlaneEnvChanges(views));
    refuseIf("new_host_variable_requires_manual_update", newHostVariables(raw.before, raw.after));
    const composeDir = posix.dirname(composeRel[0]);
    // Også de rendrede visningene: en kilde bak et uttrykk er uinterpolert bare et navn, og profil-tjenester finnes bare uinterpolert.
    await checkInfra(lkgSha, head, [...new Set(views.flat().flatMap((view) => referencedRepoPaths(view, composeDir)))]);
    return services;
  }

  const asRefusal = async (work) => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof RegisterError) throw new Refusal(error.reasons.length > 0 ? error.reasons : [error.code]);
      throw error;
    }
  };

  /**
   * Det BETRODDE oppsettet for register-kallene: siste kjente gode image og compose-fil, aldri kandidatens. Null når LKG ikke kan hentes lokalt.
   * (Eneste spor i en tørrkjøring er den interne hjelpetaggen `localhost/jarvis-release/migrate:trusted`.)
   */
  async function trustedContext(lkg, project, temporary) {
    const imageId = lkg?.images?.migrate;
    if (!imageId || !(await git.hasCommit(lkg.git_sha)) || (await docker.imageId(imageId)) !== imageId) return null;
    const dir = await exportCommit(lkg.git_sha, temporary);
    // Taggen holder imaget i live; overstyringen peker på image-ID-en, så ingen tagg kan bytte hva register-kallene kjører.
    await docker.tag(imageId, `${LOCAL_TAG}/migrate:trusted`);
    const override = writeOverride(temporary ? dirname(dir) : state.root, "override-trusted.json", { migrate: { image: imageId, pull_policy: "never" } });
    return { files: [...composeFiles(dir), override], project };
  }

  /** Registerer tilbakerullingene som ikke nådde registeret, og returnerer dem som fortsatt ikke er registrert. */
  async function recordPending(pending, confirm) {
    const left = [];
    for (const entry of pending) {
      try {
        await register.recordRollback(entry.release_id, entry.reason, confirm);
        out(`registrert den ventende tilbakerullingen av utgivelsen ${entry.release_id}`);
      } catch (error) {
        if (!(error instanceof RegisterError)) throw error;
        left.push(entry);
        warn(`den ventende tilbakerullingen av ${entry.release_id} kunne ikke registreres (${error.reasons[0] ?? error.code})`);
      }
    }
    tryWriteJournal(() => state.writePending(left));
    return left;
  }

  const unrecordedRefusal = (left) =>
    new Refusal(["rollback_unrecorded"], [
      "en tilbakerulling er ikke registrert ennå, og registeret kan derfor ha feil last-known-good:",
      ...left.map((entry) => `  utgivelse ${entry.release_id} (${short(entry.git_sha)}), årsak ${entry.reason}`),
      "den registreres av «deploy --apply», «rollback --apply» eller «baseline --apply» når registeret svarer",
      "kjenner registeret ikke utgivelsen (release_unknown), fjernes posten med «discard-pending --release <id> --apply --confirm <tenant_id>»"
    ]);

  /** Uten svar fra registeret: `--confirm` sammenlignes med tenant-id-en utføreren selv bekreftet sist. */
  function assertLocalConfirm(confirm, current, local) {
    const tenant = current?.tenant ?? local?.tenant;
    if (tenant === undefined) throw new Refusal(["confirm_unverified"], ["--confirm kan ikke kontrolleres: verken registeret eller utførerens tilstand kan leses"]);
    if (confirm !== tenant) throw new Refusal(["confirm_mismatch"], ["--confirm må være nøyaktig tenant-id-en (ingenting er byttet)"]);
  }

  async function headState() {
    const head = await git.head();
    const dirty = await git.dirtyPaths();
    if (dirty.length > 0) throw new Refusal(["worktree_dirty"], ["arbeidstreet må være nøyaktig commiten:", ...dirty.slice(0, 10)]);
    const { config } = await render(repoRoot, undefined);
    return { head, project: config.name, config };
  }

  function assertNoUnfinished() {
    const journal = state.journal();
    if (journal && UNFINISHED_PHASES.includes(journal.phase)) {
      throw new Refusal(["unfinished_operation"], [`forrige ${journal.op} stoppet i fasen «${journal.phase}»: kjør «rollback --apply» først`]);
    }
  }

  async function assertImagesPresent(images, services, code) {
    for (const name of services) {
      const id = images?.[name];
      if (!id) throw new Refusal([`${code}_incomplete`], [`LKG-manifestet mangler image for ${name}`]);
      if ((await docker.imageId(id)) !== id) throw new Refusal([`${code}_missing`], [`imaget for ${name} finnes ikke lenger lokalt (${id.slice(0, 19)})`]);
    }
  }

  /** Tjenestens containere uten engangskjøringer (`compose run`): de sier ingenting om tjenesten og må aldri forgifte helsesjekken. `null` = uleselig. */
  async function containersOf(ctx, service) {
    const list = [];
    for (const id of await docker.containerIds(ctx, service)) {
      const state_ = await docker.containerState(id);
      if (state_ === null || !state_.oneoff) list.push(state_);
    }
    return list;
  }

  async function runningStates(ctx, services) {
    const states = [];
    for (const name of services) states.push({ name, containers: await containersOf(ctx, name) });
    return states;
  }

  /** Nekter hvis tjenestene kjører med andre compose-filer enn utføreren bruker: en utrulling ville ellers stille fjernet en override. */
  function assertComposeFiles(states) {
    const known = new Set([...composeRel.map((rel) => posix.basename(rel)), "override-trusted.json", "override-candidate.json"]);
    const unknown = new Set();
    for (const { containers } of states) {
      for (const container of containers) for (const file of container?.configFiles ?? []) if (!known.has(posix.basename(file.split("\\").join("/")))) unknown.add(posix.basename(file.split("\\").join("/")));
    }
    if (unknown.size > 0) throw new Refusal(["compose_files_mismatch"], [`kjørende tjenester er laget med også ${[...unknown].join(", ")}: oppgi alle med --compose-file`]);
  }

  async function assertPostgres(ctx, config) {
    if (config.services.postgres === undefined) return;
    const ids = await docker.containerIds(ctx, "postgres");
    const state_ = ids.length > 0 ? await docker.containerState(ids[0]) : null;
    if (state_?.status !== "running") throw new Refusal(["postgres_not_running"]);
  }

  async function migrationFiles(sha) {
    const entries = (await git.tree(sha, MIGRATIONS_DIR)).filter((e) => e.path.endsWith(".sql"));
    return new Map(entries.map((e) => [posix.basename(e.path), e.oid]));
  }

  async function readSql(oids) {
    const blobs = await git.blobs(oids);
    return (oid) => blobs.get(oid).toString("utf8");
  }

  /** Skanner de nye migrasjonsfilene mot dem LKG allerede har. Brytende eller ukjent setningstype = nekt. */
  async function scanSince(lkgFiles, newFiles, code) {
    const sql = await readSql([...lkgFiles.values(), ...newFiles.map((f) => f.oid)]);
    const result = scanMigrations({ newFiles: newFiles.map((f) => ({ name: f.name, sql: sql(f.oid) })), oldFiles: [...lkgFiles].map(([name, oid]) => ({ name, sql: sql(oid) })) });
    if (!result.compatible) {
      throw new Refusal([code], ["brytende eller ukjente setninger (kontraktfasen er en egen, manuell utgivelse):", ...result.breaking.slice(0, 20).map((b) => `${b.file}:${b.line} ${b.kind}${b.object ? ` ${b.object}` : ""}`)]);
    }
    return result;
  }

  /** Infra-filer utenom det utrullingen selv tar med, og filene oppsettet viser til (`referenced`: Dockerfile, seccomp, env-/monterte filer): endret = manuell vei. */
  async function checkInfra(lkgSha, headSha, referenced) {
    const index = async (sha) => new Map((await git.tree(sha)).map((e) => [e.path, `${e.mode}:${e.oid}`]));
    const [before, after] = await Promise.all([index(lkgSha), index(headSha)]);
    const paths = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p));
    const infra = paths.filter((p) => p.startsWith("infra/local/") && !DEPLOYABLE_INFRA.test(p));
    const read = paths.filter((p) => referenced.some((r) => r === "" || p === r || p.startsWith(`${r}/`)));
    const changed = [...new Set([...infra, ...read])].sort();
    if (changed.length > 0) throw new Refusal(["infra_change_requires_manual_update"], changed);
  }

  async function preflightDeploy({ releaseId, stage, withMigrations, confirm, temporary }) {
    assertNoUnfinished();
    const { head, project, config } = await headState();
    // Med en ugyldig verdi blir verken kandidaten eller en tilbakerulling etterpå frisk: stopp før registeret leses og noe bygges.
    if (invalidReleaseFlag(config)) throw new Refusal(["release_plane_flag_invalid"], [`${FLAG_ADVICE} før du ruller ut (ingenting er bygd eller byttet)`]);
    // En utrulling leser ALDRI registeret med utsjekkens compose-filer: det er kandidatens, og de er ikke kontrollert ennå. Derfor kreves den lokale LKG-kopien (`baseline` skriver den).
    const local = state.lkg();
    if (local === null) throw new Refusal(["local_lkg_missing"], ["den lokale LKG-kopien mangler (ny vert eller ny tilstandsmappe): sjekk ut commiten som faktisk kjører, kjør «baseline --apply», og prøv igjen"]);
    trusted.ctx = await trustedContext(local.current, config.name, temporary);
    if (trusted.ctx === null) throw new Refusal(["register_image_missing"], ["LKG-ens migrate-image eller commit finnes ikke lokalt (git fetch, eller ny «baseline» på den kjørende commiten)"]);
    const pending = state.pending();
    let answer = await asRefusal(() => register.lkg(releaseId, confirm));
    if (pending.length > 0) {
      // En tørrkjøring kan ikke registrere: den nektes, så registerets LKG aldri brukes mens en tilbakerulling mangler.
      const left = temporary ? pending : await recordPending(pending, confirm);
      if (left.length > 0) throw unrecordedRefusal(left);
      answer = await asRefusal(() => register.lkg(releaseId, confirm));
    }
    const release = answer.release;
    if (!release) throw new Refusal(["release_unknown"]);
    if (release.git_sha !== head) throw new Refusal(["head_is_not_release_commit"], [`HEAD er ${short(head)}, utgivelsen gjelder ${short(release.git_sha)}: sjekk ut den commiten først`]);
    const lkg = answer.lkg;
    if (!lkg) throw new Refusal(["last_known_good_missing"], ["registrer en grunnlinje først: «baseline»"]);
    if (!(await git.hasCommit(lkg.git_sha))) throw new Refusal(["lkg_commit_unavailable"], [`commiten ${lkg.git_sha} finnes ikke lokalt (git fetch)`]);

    const lkgDir = await exportCommit(lkg.git_sha, temporary);
    const headDir = await exportCommit(head, temporary);
    // Uten `-p` velger compose navnet selv: endrer commiten det, ville utrullingen startet et NYTT prosjekt ved siden av det kjørende.
    const lkgProject = (await render(lkgDir, undefined)).config.name;
    if (lkgProject !== project) throw new Refusal(["project_name_changed"], [`compose-prosjektet er «${project}» i commiten og «${lkgProject}» i LKG: rull ut for hånd og registrer en ny grunnlinje`]);
    const services = await guardCompose({ lkgSha: lkg.git_sha, head, lkgDir, headDir, project });
    await assertImagesPresent(lkg.images, services.built, "lkg_image");
    // Tilbakebyttet bruker LKG-oppsettet med LKG-ens egen sha; config_hash regnes env-uavhengig.
    const before = await render(lkgDir, project, lkg.git_sha);
    const after = await render(headDir, project);

    trusted.ctx = await trustedContext(lkg, project, temporary);
    if (trusted.ctx === null) throw new Refusal(["lkg_image_missing"], ["LKG-imaget for migrate finnes ikke lokalt"]);
    // Porten klassifiserer det utrullingen faktisk endrer, og holder det mot den erklærte klassen.
    const change = { diff: await git.rawDiff(lkg.git_sha, head), lkg: lkg.git_sha };
    if (Buffer.byteLength(change.diff, "utf8") > MAX_DIFF_BYTES) throw new Refusal(["release_diff_too_large"], ["endringen mot LKG er for stor til å vurderes: rull ut for hånd og registrer en ny grunnlinje"]);
    const verdict = await asRefusal(() => register.preflight(releaseId, stage, confirm, change));
    if (!verdict.allowed) throw new Refusal(verdict.reasons, gateHint(verdict.reasons));

    const [lkgFiles, headFiles] = await Promise.all([migrationFiles(lkg.git_sha), migrationFiles(head)]);
    const removed = [...lkgFiles.keys()].filter((n) => !headFiles.has(n));
    if (removed.length > 0) throw new Refusal(["migration_removed_since_lkg"], removed);
    const modified = [...lkgFiles].filter(([n, oid]) => headFiles.get(n) !== oid).map(([n]) => n);
    if (modified.length > 0) throw new Refusal(["migration_modified_since_lkg"], modified);
    const added = [...headFiles].filter(([n]) => !lkgFiles.has(n)).map(([name, oid]) => ({ name, oid })).sort((a, b) => (a.name < b.name ? -1 : 1));
    if (added.length > 0) await scanSince(lkgFiles, added, "migration_breaking");
    // Skjemaendringer har gulv E2 (samme regel som i porten; her mot migrasjonsfilene utføreren selv har lest).
    if (added.length > 0 && verdict.change_class !== "E2") {
      throw new Refusal(["migrations_require_class_e2"], [...gateHint(["migrations_require_class_e2"]), ...added.map((f) => f.name)]);
    }

    const plan = await asRefusal(() => register.plan(trusted.ctx));
    if (plan.checksum_mismatches.length > 0) throw new Refusal(["migration_checksum_mismatch"], plan.checksum_mismatches);
    const ahead = plan.unknown_applied.filter((n) => !headFiles.has(n));
    if (ahead.length > 0) throw new Refusal(["database_ahead_of_release"], ahead);
    if (added.length > 0 && !withMigrations) {
      throw new Refusal(["migrations_require_with_migrations_flag"], ["utgivelsen har nye (additive) migrasjoner; klassen i registeret er oppgitt av deg. Bekreft med --with-migrations:", ...added.map((f) => f.name)]);
    }

    const ctx = checkout(project);
    await assertPostgres(ctx, after.config);
    const states = await runningStates(ctx, services.longRunning);
    assertComposeFiles(states);
    const warnings = [];
    for (const { name, containers } of states) {
      if (containers.length === 0 || containers.some((c) => c?.image !== lkg.images[name])) warnings.push(`running_differs_from_lkg:${name}`);
    }
    return {
      head, project, releaseId, stage, release, verdict, change, lkg, lkgDir, headDir, before, after, services, added,
      migrationHead: [...headFiles.keys()].sort().at(-1), headNames: new Set(headFiles.keys()), warnings
    };
  }

  function printPlan(plan) {
    out(`utgivelse ${plan.releaseId}: ${plan.stage} av ${short(plan.head)} (${plan.verdict.change_class} ${plan.verdict.kind}), klar for utrulling`);
    out(`last-known-good: ${short(plan.lkg.git_sha)}; tjenester: ${plan.services.longRunning.join(", ")} (+ ${plan.services.built.filter((s) => !plan.services.longRunning.includes(s)).join(", ") || "ingen"})`);
    out(plan.added.length === 0 ? "nye migrasjoner: ingen" : `nye migrasjoner (skannet som kompatible): ${plan.added.map((f) => f.name).join(", ")}`);
    for (const warning of plan.warnings) warn(`advarsel: ${warning}`);
  }

  /** Venter til alle tjenestene kjører NØYAKTIG de ventede imagene, er friske og står stabilt uten omstarter gjennom `settle`-vinduet. */
  async function waitHealthy(ctx, services, expected, { abortable }) {
    const start = now();
    let stableSince = null;
    let lastRestarts = "";
    let last = "no_container";
    for (;;) {
      if (abortable && abortSignal.aborted) return { ok: false, reason: "aborted" };
      let ready = true;
      const restarts = [];
      for (const name of services) {
        const containers = await containersOf(ctx, name);
        if (containers.length === 0) {
          ready = false;
          last = `no_container:${name}`;
        }
        for (const container of containers) {
          if (container === null) {
            ready = false;
            last = `no_state:${name}`;
            continue;
          }
          if (container.image !== expected[name]) return { ok: false, reason: "image_mismatch", detail: name };
          if (container.health === "unhealthy") return { ok: false, reason: "unhealthy", detail: name };
          if (container.status !== "running" || (container.health !== "healthy" && container.health !== "none")) {
            ready = false;
            last = `${container.status}/${container.health}:${name}`;
          }
          restarts.push(`${name}:${container.restarts}`);
        }
      }
      const key = restarts.join(",");
      if (ready) {
        if (stableSince === null || key !== lastRestarts) stableSince = now();
        if (now() - stableSince >= timing.settleMs) return { ok: true };
      } else {
        stableSince = null;
      }
      lastRestarts = key;
      if (now() - start >= timing.healthTimeoutMs) return { ok: false, reason: "health_timeout", detail: last };
      await sleep(timing.pollMs);
    }
  }

  /** Bytter tilbake til LKG: de lagrede image-id-ene og commitens egne compose-filer. Ett nytt forsøk før den gir opp. */
  async function restore({ lkg, lkgDir, config, project }) {
    const services = servicesOf(config);
    for (const name of services.built) {
      if (!lkg.images?.[name] || (await docker.imageId(lkg.images[name])) !== lkg.images[name]) throw new Failure("lkg_image_missing", name);
    }
    for (const name of services.built) await docker.tag(lkg.images[name], services.image(name));
    const ctx = { files: composeFiles(lkgDir), project, env: { JARVIS_BUILD_SHA: lkg.git_sha } };
    let last = new Failure("rollback_up_failed");
    for (let attempt = 1; attempt <= 2; attempt++) {
      const up = await docker.up(ctx, services.longRunning);
      if (up.ok) {
        const health = await waitHealthy(ctx, services.longRunning, lkg.images, { abortable: false });
        if (health.ok) return services;
        last = new Failure("rollback_unhealthy", health.detail ?? health.reason);
      } else {
        last = new Failure("rollback_up_failed");
      }
      if (attempt === 1) warn(`rollback-forsøk ${attempt} feilet (${last.code}); prøver én gang til`);
    }
    throw last;
  }

  const savePendingManifest = (manifest) => writeFileSync(join(state.root, "pending-manifest.json"), `${JSON.stringify(manifest)}\n`, { mode: 0o600 });

  function manualRecordHints({ releaseId, sha, reason, confirm, unknown = false }) {
    const tenant = confirm ?? "<tenant_id>";
    // Registeret har ikke utgivelsen: «record rollback» ville bare gitt samme avslag, og posten ville stoppet deploy og baseline for alltid uten en vei ut.
    if (unknown) {
      warn(`registeret kjenner ikke utgivelsen ${releaseId}, så tilbakerullingen kan ikke registreres der: den står som ventende og stopper deploy og baseline`);
      warn(`kontroller registeret (gjenopprettet database?); gi deretter opp posten med «discard-pending --release ${releaseId} --apply --confirm ${tenant}»`);
      return;
    }
    warn(`registrer for hånd: ops/nas/release.sh record rollback --release ${releaseId} --reason ${reason} --confirm ${tenant}`);
    if (sha) warn(`(manifestet for ${short(sha)} ligger i utførerens tilstandsmappe: pending-manifest.json)`);
  }

  /** Husker en tilbakerulling registeret ikke fikk: den registreres før neste handling, og shaen velges aldri som mål. */
  function addPending(entry) {
    let entries = [];
    try {
      entries = state.pending();
    } catch {
      entries = [];
    }
    state.writePending([...entries.filter((e) => e.release_id !== entry.release_id), entry]);
  }

  /** Registrerer utfallet (usunt manifest + tilbakerulling). En registerfeil stopper aldri selve tilbakerullingen. */
  async function recordOutcome({ releaseId, sha, unhealthy, manifest, reason, confirm }) {
    const missed = [];
    if (unhealthy && manifest) {
      try {
        await register.recordManifest({ sha, releaseId, health: "unhealthy", manifest, confirm });
      } catch (error) {
        missed.push(`manifest:${error?.reasons?.[0] ?? error?.code ?? "error"}`);
        tryWriteJournal(() => savePendingManifest(manifest));
      }
    }
    try {
      await register.recordRollback(releaseId, reason, confirm);
    } catch (error) {
      missed.push(`rollback:${error?.reasons?.[0] ?? error?.code ?? "error"}`);
      tryWriteJournal(() => addPending({ release_id: releaseId, git_sha: sha, reason }));
    }
    if (missed.length > 0) {
      warn(`registeret fikk IKKE hele utfallet (${missed.join(", ")})`);
      manualRecordHints({ releaseId, sha: unhealthy ? sha : null, reason, confirm, unknown: missed.includes("rollback:release_unknown") });
    }
    return missed;
  }

  /**
   * Hva running.json skal si etter at `target` er satt tilbake; `null` = behold posten, fordi byttet gjenopprettet NØYAKTIG det som sto der (samme commit og samme image). Da angrer «rollback» fortsatt
   * utgivelsen under en mislykket hotfix. Ellers huskes en utrullet utgivelse som ble byttet ut uten å bli merket (`displaced`), så «rollback» aldri sier «ingenting å gjøre» forbi den.
   */
  function restoredEntry(previous, { releaseId, target, tenant, built }) {
    const unchanged = previous && previous.git_sha === target.git_sha && built.every((name) => previous.images?.[name] === target.images[name]);
    if (unchanged && previous.displaced?.release_id !== releaseId) return null;
    const under = previous?.source === "deploy" && previous.release_id ? { release_id: previous.release_id, git_sha: previous.git_sha } : previous?.displaced;
    return { source: "rollback", release_id: releaseId, git_sha: target.git_sha, images: target.images, tenant, ...(under && under.release_id !== releaseId ? { displaced: under } : {}) };
  }

  const displacedHint = ({ release_id: id }) => `utgivelsen ${id} var satt i drift og ble byttet ut uten å bli merket som tilbakerullet: angre den med «rollback --release ${id}»`;

  /** En journalfeil (full disk) må aldri hindre selve tilbakerullingen. */
  function tryWriteJournal(write) {
    try {
      write();
    } catch (error) {
      warn(`advarsel: journalen kunne ikke skrives (${error?.code ?? "error"})`);
    }
  }

  /** `:lkg`-taggene holder imagene i live mot `docker image prune`; en feil her endrer ikke utfallet av noe som alt er registrert. */
  async function tryTagLkg(names, images) {
    for (const name of names) {
      try {
        await docker.tag(images[name], `${LOCAL_TAG}/${name}:lkg`);
      } catch (error) {
        warn(`advarsel: imaget for ${name} fikk ikke lkg-taggen (${error?.code ?? "error"}); ikke slett det med «docker image prune»`);
      }
    }
  }

  async function rollbackAfterFailure(plan, journal, entry, error, confirm) {
    const code = typeof error?.code === "string" && /^[a-z_]{1,64}$/.test(error.code) ? error.code : "deploy_error";
    warn(`utrullingen feilet (${code}${error?.detail ? `: ${error.detail}` : ""}); ruller tilbake til ${short(plan.lkg.git_sha)}`);
    tryWriteJournal(() => journal("rolling_back", { code }));
    const reason = code === "aborted" ? "owner_decision" : "health_check_failed";
    const outcome = { releaseId: plan.releaseId, sha: plan.head, unhealthy: code !== "aborted", manifest: entry.manifest, reason, confirm };
    // Det som sto i drift FØR forsøket (et mislykket forsøk har ikke skrevet noe).
    const previous = optionalState(() => state.running(), "running-tilstanden");
    const switchedBack = () => tryWriteJournal(() => {
      const next = restoredEntry(previous, { releaseId: plan.releaseId, target: plan.lkg, tenant: confirm, built: plan.services.built });
      if (next) state.writeRunning(next);
      const displaced = next ? next.displaced : previous?.displaced;
      if (displaced) warn(displacedHint(displaced));
    });
    try {
      await restore({ lkg: plan.lkg, lkgDir: plan.lkgDir, config: plan.before.config, project: plan.project });
    } catch (failure) {
      tryWriteJournal(() => journal("rollback_failed", { code: failure?.code ?? "error" }));
      warn(`ROLLBACK FEILET (${failure?.code ?? "error"}). Tjenestene må settes tilbake for hånd til ${plan.lkg.git_sha}:`);
      for (const name of plan.services.built) warn(`  docker image tag ${plan.lkg.images[name]} ${plan.services.image(name)}`);
      warn("  docker compose up -d --no-build (fra en utsjekk av LKG-commiten), og kjør deretter «rollback --apply» på nytt");
      await recordOutcome(outcome);
      return EXIT.rollbackFailed;
    }
    switchedBack();
    const missed = await recordOutcome(outcome);
    tryWriteJournal(() => journal("rolled_back", { code }));
    const recorded = missed.some((entry) => entry.startsWith("rollback:")) ? "tilbakerullingen er IKKE registrert (se over)" : `utrullingen av ${short(plan.head)} er registrert som tilbakerullet`;
    out(`rullet tilbake til ${plan.lkg.git_sha} (nøyaktig siste kjente gode image); ${recorded}`);
    return EXIT.rolledBack;
  }

  async function executeDeploy(plan, confirm) {
    const entry = { op: "deploy", release_id: plan.releaseId, stage: plan.stage, git_sha: plan.head, lkg: pickLkg(plan.lkg), manifest: null };
    const journal = (phase, extra = {}) => state.writeJournal({ ...entry, phase, ...extra });
    const stop = (code, detail) => {
      journal("failed_before_switch", { code });
      throw new Refusal([code], [detail ?? "ingenting er byttet; kjørende tjenester er urørt"]);
    };
    state.writeLkg(pickLkg(plan.lkg), confirm);
    journal("building");
    for (const name of plan.services.built) await docker.tag(plan.lkg.images[name], `${LOCAL_TAG}/${name}:lkg`);

    const candidateTag = `c-${short(plan.head)}`;
    const override = writeOverride(state.root, "override-candidate.json", Object.fromEntries(plan.services.built.map((name) => [name, { image: `${LOCAL_TAG}/${name}:${candidateTag}`, pull_policy: "never" }])));
    const candidate = { files: [...composeFiles(plan.headDir), override], project: plan.project, env: { JARVIS_BUILD_SHA: plan.head } };
    out(`bygger kandidatimagene for ${short(plan.head)} (kjørende tjenester er urørt) ...`);
    const built = await docker.build(candidate, plan.services.built, { abortSignal });
    if (!built.ok) stop(built.aborted ? "aborted" : built.timedOut ? "build_timeout" : "build_failed");
    const images = {};
    for (const name of plan.services.built) {
      images[name] = await docker.imageId(`${LOCAL_TAG}/${name}:${candidateTag}`);
      if (images[name] === null) stop("candidate_image_missing");
    }
    if (abortSignal.aborted) stop("aborted");
    // Byggingen kan ha tatt lang tid: før kandidatkode kjører med nøklene (også `migrate --plan`) sjekkes frys, budsjett og trinn på nytt, uten å bruke av budsjettet.
    const again = await asRefusal(() => register.preflight(plan.releaseId, plan.stage, confirm, plan.change)).catch((error) => stop(error.reasons?.[0] ?? "preflight_unavailable"));
    if (!again.allowed) {
      journal("failed_before_switch", { code: again.reasons[0] ?? "preflight_refused" });
      throw new Refusal(again.reasons, ["forhåndssjekken sa nei etter byggingen: ingenting er byttet, og ingen kandidatkode har kjørt med nøklene", ...gateHint(again.reasons)]);
    }
    const candidatePlan = await asRefusal(() => register.plan(candidate)).catch((error) => stop(error.reasons?.[0] ?? "migration_plan_unavailable"));
    if (candidatePlan.checksum_mismatches.length > 0 || candidatePlan.unknown_applied.length > 0) stop("database_ahead_of_release");
    if (candidatePlan.pending.some((name) => !plan.added.some((f) => f.name === name))) stop("unexpected_pending_migrations", `ventende migrasjoner utenom de nye: ${candidatePlan.pending.join(", ")}`);
    entry.manifest = { images, config_hash: configHash(plan.after.canonical, state.salt()), migration_head: plan.migrationHead };
    if (abortSignal.aborted) stop("aborted");

    journal("gating");
    let gate;
    try {
      gate = await asRefusal(() => register.gatedDeploy(plan.releaseId, plan.stage, confirm, plan.change));
    } catch (error) {
      journal("failed_before_switch", { code: error.reasons?.[0] ?? "gate_unavailable" });
      throw error;
    }
    if (!gate.allowed || !gate.recorded) stop(gate.reasons[0] ?? "gate_refused", `porten sa nei (${gate.reasons.join(", ")}); ingenting er byttet`);
    // Et avbrudd mens porten svarte: ingenting migreres eller byttes (utrullingen står som autorisert og teller i budsjettet).
    if (abortSignal.aborted) stop("aborted", "avbrutt før migrering: ingenting er byttet (utrullingen er registrert som autorisert og teller i budsjettet)");

    mayHaveSwitched = true;
    try {
      journal("migrating");
      const migrated = await docker.runOneShot(candidate, "migrate", [], { timeoutMs: MIGRATE_TIMEOUT_MS });
      if (migrated.code !== 0 || migrated.timedOut) throw new Failure("migrate_failed");
      if (abortSignal.aborted) throw new Failure("aborted");
      journal("switching");
      for (const name of plan.services.built) await docker.tag(images[name], plan.services.image(name));
      const ctx = { files: composeFiles(plan.headDir), project: plan.project, env: { JARVIS_BUILD_SHA: plan.head } };
      const up = await docker.up(ctx, plan.services.longRunning);
      if (!up.ok) throw new Failure("up_failed");
      if (abortSignal.aborted) throw new Failure("aborted");
      journal("verifying");
      out("venter på friske tjenester ...");
      const health = await waitHealthy(ctx, plan.services.longRunning, images, { abortable: true });
      if (!health.ok) throw new Failure(health.reason, health.detail);
    } catch (error) {
      return rollbackAfterFailure(plan, journal, entry, error, confirm);
    }

    // Byttet er vellykket: dette er det utføreren nå har i drift, uansett om registreringen under lykkes.
    tryWriteJournal(() => state.writeRunning({ source: "deploy", release_id: plan.releaseId, git_sha: plan.head, images, tenant: confirm }));
    tryWriteJournal(() => journal("recording"));
    try {
      await register.recordManifest({ sha: plan.head, releaseId: plan.releaseId, health: "healthy", lkg: plan.stage === "full", manifest: entry.manifest, confirm });
    } catch (error) {
      tryWriteJournal(() => {
        journal("deployed_unrecorded", { code: error?.code ?? "error" });
        savePendingManifest(entry.manifest);
      });
      warn(`utrullet og friskt, men IKKE registrert (${error?.code ?? "error"}). Registrer for hånd:`);
      warn(`  ops/nas/release.sh record manifest --sha ${plan.head} --release ${plan.releaseId} --health healthy${plan.stage === "full" ? " --lkg" : ""} --manifest-stdin --confirm ${confirm} < ${join(state.root, "pending-manifest.json")}`);
      return EXIT.unrecorded;
    }
    if (plan.stage === "full") {
      tryWriteJournal(() => state.writeLkg({ git_sha: plan.head, release_id: plan.releaseId, ...entry.manifest, recorded_at: new Date(now()).toISOString() }, confirm));
      await tryTagLkg(plan.services.built, images);
    }
    tryWriteJournal(() => {
      journal("done");
      state.pruneTrees([plan.headDir, plan.lkgDir]);
    });
    out(`utrullet: ${plan.stage} av ${short(plan.head)} er frisk og registrert${plan.stage === "full" ? " som last-known-good" : ""}`);
    out(`LKG ligger i registeret (kommer med i jarvis-dumpen i backup-settet); off-site: ${offsiteStatus(envFile, env)}`);
    return EXIT.ok;
  }

  async function deploy({ releaseId, stage, withMigrations, apply, confirm }) {
    const plan = await preflightDeploy({ releaseId, stage, withMigrations, confirm, temporary: !apply });
    printPlan(plan);
    if (!apply) {
      out("tørrkjøring (ingenting er byttet eller registrert); kjør med --apply --confirm <tenant_id> for å rulle ut");
      return EXIT.ok;
    }
    return executeDeploy(plan, confirm);
  }

  /** En ødelagt tilstandsfil i utføreren selv må aldri blokkere rollback eller status: de fortsetter med det registeret og docker viser (deploy og baseline nekter). */
  function optionalState(read, without, damaged = () => undefined) {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof StateError)) throw error;
      warn(`advarsel: ${error.code}; fortsetter uten ${without}`);
      damaged();
      return null;
    }
  }

  /** Lokal LKG til rollback og status: lkg.json, ellers reservekopien (utrulling krever en lesbar lkg.json). */
  function localCopy(damaged) {
    return optionalState(() => state.lkg(), "den lokale LKG-kopien", damaged) ?? optionalState(() => state.lkgBackup(), "reservekopien av LKG");
  }

  /**
   * Rollback = angre det utføreren sist satte i drift (running.json), eller den avbrutte utrullingen. Kan utgivelsen ikke bestemmes sikkert, kreves `--release`; rollback sier aldri «ingenting å
   * gjøre» uten å VITE at det som er satt i drift er målet (en utgivelse kan ha identiske image-id-er).
   */
  async function rollback({ releaseId: requested, reason, apply, confirm }) {
    let stateDamaged = false;
    const markDamaged = () => { stateDamaged = true; };
    const journalled = optionalState(() => state.journal(), "journalen", markDamaged);
    const unfinished = journalled && UNFINISHED_PHASES.includes(journalled.phase) && journalled.lkg ? journalled : null;
    const current = optionalState(() => state.running(), "running-tilstanden", markDamaged);
    const pending = optionalState(() => state.pending(), "listen over uregistrerte tilbakerullinger", markDamaged);
    if (pending === null && !requested) throw new Refusal(["release_required"], ["listen over uregistrerte tilbakerullinger er uleselig: oppgi utgivelsen med --release"]);
    const { config } = await render(repoRoot, undefined);
    const project = config.name;
    // Veien tilbake blokkeres aldri av dette, men uten rettet verdi blir heller ikke LKG-ens api friskt.
    const badFlag = invalidReleaseFlag(config);
    if (badFlag) warn(`advarsel: release_plane_flag_invalid: ${FLAG_ADVICE} før du ruller tilbake`);
    let releaseId = requested ?? unfinished?.release_id ?? null;
    if (releaseId === null && current?.source === "deploy") {
      // Stoppede containere sier ingenting nytt; et ANNET image betyr at noe utenom utføreren har endret det som kjører.
      const running = await runningStates(checkout(project), servicesOf(config).longRunning);
      if (!running.every(({ name, containers }) => containers.every((c) => c?.image === current.images?.[name]))) {
        throw new Refusal(["release_undetermined"], ["de kjørende containerne er ikke de utføreren sist satte i drift: oppgi utgivelsen med --release"]);
      }
      releaseId = current.release_id;
    }
    if (requested && current?.source === "deploy" && current.release_id !== requested) warn(`advarsel: utføreren satte sist utgivelsen ${current.release_id} i drift, ikke ${requested}`);

    const local = localCopy(markDamaged);
    trusted.ctx = local ? await trustedContext(local.current, config.name, !apply) : null;
    const readRegister = async () => {
      try {
        return await register.lkg(releaseId ?? undefined, apply ? confirm : undefined);
      } catch (error) {
        if (!(error instanceof RegisterError)) throw error;
        if (error.code === "confirm_mismatch") throw new Refusal(["confirm_mismatch"], ["--confirm må være nøyaktig tenant-id-en (ingenting er byttet)"]);
        if (error.reasons.includes("release_unknown")) {
          // Kun en `--release` eieren selv oppga nektes. En id utføreren har utledet (f.eks. en database gjenopprettet fra før utgivelsen) skal aldri stoppe selve tilbakerullingen.
          if (requested) throw new Refusal(["release_unknown"]);
          warn(`registeret kjenner ikke utgivelsen ${releaseId} (gjenopprettet database?); bruker den lokale kopien`);
          return null;
        }
        warn(`registeret kan ikke leses (${error.reasons[0] ?? error.code}); bruker den lokale kopien`);
        if (!badFlag && error.reasons.includes("release_plane_flag_invalid")) warn(`${FLAG_ADVICE} før du ruller tilbake`);
        return null;
      }
    };
    let answer = null;
    if (trusted.ctx === null) warn(`registeret kan ikke leses (${local ? "register_image_missing" : "local_lkg_missing"}); bruker den lokale kopien`);
    else answer = await readRegister();

    let waiting = pending ?? [];
    if (apply && answer && waiting.length > 0) {
      waiting = await recordPending(waiting, confirm);
      answer = await readRegister();
    }
    const localEntries = local ? [local.current, ...(local.previous ?? [])].filter(Boolean) : [];
    if (!answer) {
      if (apply) assertLocalConfirm(confirm, current, local);
      if (requested && ![current, current?.displaced, unfinished, journalled, ...waiting, ...localEntries].some((e) => e?.release_id === requested)) {
        throw new Refusal(["release_unverified"], ["registeret kan ikke leses, og utgivelsen er ukjent for utføreren (se «status»)"]);
      }
    }
    const releaseSha = answer?.release?.git_sha
      ?? (releaseId === null ? null : [current?.source === "deploy" ? current : null, current?.displaced, journalled, ...waiting, ...localEntries].find((e) => e?.release_id === releaseId)?.git_sha ?? null);
    // Commiten som rulles bort og commiter med uregistrert tilbakerulling velges aldri som mål.
    const excluded = new Set([releaseSha, ...waiting.map((e) => e.git_sha)].filter(Boolean));
    const ownLkg = unfinished && (!requested || requested === unfinished.release_id) ? unfinished.lkg : null;
    const target = [ownLkg, answer?.lkg, ...localEntries].find((entry) => entry && !excluded.has(entry.git_sha)) ?? null;
    if (!target) throw new Refusal(["no_rollback_target"], ["ingen brukbar LKG i registeret eller lokalt: sjekk ut en kjent god commit, sett den i drift for hånd og kjør «baseline --apply»"]);
    if (!(await git.hasCommit(target.git_sha))) throw new Refusal(["lkg_commit_unavailable"], [`commiten ${target.git_sha} finnes ikke lokalt (git fetch)`]);
    const targetDir = await exportCommit(target.git_sha, !apply);
    const rendered = await render(targetDir, project, target.git_sha);
    const services = servicesOf(rendered.config);
    await assertImagesPresent(target.images, services.built, "lkg_image");
    const states = await runningStates(checkout(project), services.longRunning);
    assertComposeFiles(states);
    const atTarget = states.every(({ name, containers }) => containers.length > 0 && containers.every((c) => c?.image === target.images[name] && c.status === "running" && c.health !== "unhealthy"));
    const tenant = answer ? confirm : current?.tenant ?? local?.tenant;
    if (atTarget && !unfinished) {
      if (current !== null && current.git_sha === target.git_sha) {
        const displaced = current.displaced ?? null;
        // En mislykket utrulling ble rullet tilbake forbi en utgivelse: «ingenting å gjøre» ville skjult at den står umerket. Eieren må navngi den.
        if (displaced && releaseId === null) throw new Refusal(["release_undetermined"], [displacedHint(displaced)]);
        const undoDisplaced = displaced !== null && releaseId === displaced.release_id;
        out(`tjenestene kjører allerede last-known-good ${target.git_sha}: ${undoDisplaced ? "ingen tjenester byttes" : "ingenting å gjøre"}`);
        // Ødelagte tilstandsfiler skrives på nytt fra det som faktisk kjører, ellers ville de blokkert all videre utrulling.
        if (apply && stateDamaged) {
          tryWriteJournal(() => {
            state.writeLkg(pickLkg(target), tenant);
            const next = restoredEntry(current, { releaseId, target, tenant, built: services.built });
            if (next) state.writeRunning(next);
            state.writeJournal({ op: "rollback", phase: "rolled_back", release_id: releaseId, stage: null, git_sha: releaseSha, lkg: pickLkg(target) });
            if (pending === null) state.writePending([]);
          });
          out("utførerens tilstandsfiler er skrevet på nytt");
        }
        if (undoDisplaced) {
          // Utgivelsen er alt byttet ut; her gjenstår bare å merke den.
          if (!apply) {
            out(`tørrkjøring: utgivelsen ${releaseId} ville blitt registrert som tilbakerullet; kjør med --apply --confirm <tenant_id>`);
            return EXIT.ok;
          }
          const next = restoredEntry(current, { releaseId, target, tenant, built: services.built });
          tryWriteJournal(() => state.writeRunning(next));
          const missed = await recordOutcome({ releaseId, sha: releaseSha, unhealthy: false, manifest: null, reason: reason ?? "owner_decision", confirm });
          tryWriteJournal(() => state.writeJournal({ op: "rollback", phase: "rolled_back", release_id: releaseId, stage: null, git_sha: releaseSha, lkg: pickLkg(target) }));
          return missed.length > 0 ? EXIT.unrecorded : EXIT.ok;
        }
        if (requested) {
          // «Allerede merket» sies bare når utføreren selv har rullet den tilbake, registeret kjenner den og ingenting venter på registrering.
          const marked = answer !== null && pending !== null && !waiting.some((e) => e.release_id === requested) &&
            ((current.source === "rollback" && current.release_id === requested) || (journalled?.phase === "rolled_back" && journalled.release_id === requested));
          if (marked) out(`utgivelsen ${requested} er allerede registrert som tilbakerullet`);
          else warn(`utgivelsen ${requested} er IKKE merket som tilbakerullet av dette; skal den ikke videre: ops/nas/release.sh record rollback --release ${requested} --reason ${reason ?? "owner_decision"} --confirm <tenant_id>`);
          if (displaced) warn(displacedHint(displaced));
        }
        return EXIT.ok;
      }
      if (releaseId === null) throw new Refusal(["release_undetermined"], ["utføreren vet ikke hvilken utgivelse som er satt i drift: oppgi den med --release"]);
    }
    const targetContext = await trustedContext(target, project, !apply);
    if (targetContext) trusted.ctx = targetContext;
    // Kun den avbrutte utrullingens EGEN LKG er alt bevist (forhåndssjekken skannet migrasjonene); ethvert annet mål må bevise at skjemaet tåler gammel kode.
    if (target !== unfinished?.lkg) await assertRollbackCompatible(target, releaseSha);
    out(`rollback til ${target.git_sha} (${releaseId ? `utgivelse ${releaseId}` : "uten utgivelse"}); tjenester: ${services.longRunning.join(", ")}`);
    if (!apply) {
      out("tørrkjøring (ingenting er byttet eller registrert); kjør med --apply --confirm <tenant_id> for å rulle tilbake");
      return EXIT.ok;
    }
    const entry = { op: "rollback", release_id: releaseId, stage: unfinished?.stage ?? null, git_sha: releaseSha, lkg: pickLkg(target) };
    mayHaveSwitched = true;
    tryWriteJournal(() => state.writeJournal({ ...entry, phase: "rolling_back" }));
    try {
      await restore({ lkg: target, lkgDir: targetDir, config: rendered.config, project });
    } catch (failure) {
      tryWriteJournal(() => state.writeJournal({ ...entry, phase: "rollback_failed", code: failure?.code ?? "error" }));
      warn(`ROLLBACK FEILET (${failure?.code ?? "error"}${failure?.detail ? `: ${failure.detail}` : ""}); rett opp og kjør «rollback --apply» på nytt`);
      return EXIT.rollbackFailed;
    }
    const next = restoredEntry(current, { releaseId, target, tenant, built: services.built });
    if (next) tryWriteJournal(() => state.writeRunning(next));
    const stillDisplaced = next ? next.displaced : current?.displaced;
    if (stillDisplaced) warn(displacedHint(stillDisplaced));
    const drift = configHash((await render(targetDir, project)).canonical, state.salt()) !== target.config_hash;
    if (drift) warn("advarsel: config_drift_since_lkg (oppsettet eller env-filen er endret siden LKG; imagene er likevel nøyaktig LKG)");
    if (pending === null) tryWriteJournal(() => state.writePending([]));
    if (answer && answer.chain_ok === false) warn("advarsel: registerkjeden verifiserer ikke; kontroller registeret før du bruker det til noe mer");
    const missed = releaseId ? await recordOutcome({ releaseId, sha: releaseSha, unhealthy: false, manifest: null, reason: reason ?? "owner_decision", confirm }) : [];
    tryWriteJournal(() => {
      state.writeLkg(pickLkg(target), tenant);
      state.writeJournal({ ...entry, phase: "rolled_back" });
    });
    out(`rullet tilbake til ${target.git_sha}`);
    if (releaseId === null) warn("ingen utgivelse er merket som tilbakerullet (utføreren hadde ingen i drift å angre)");
    // Uten running-tilstand vet utføreren ikke hva som sto der: utført, men ikke registrert.
    const unattributed = releaseId === null && current === null;
    return missed.length > 0 || unattributed ? EXIT.unrecorded : EXIT.ok;
  }

  /** Nekter rollback når migrasjonene anvendt siden målet har brytende setninger: gammel kode virker da ikke mot dette skjemaet. */
  async function assertRollbackCompatible(target, releaseSha) {
    const targetFiles = await migrationFiles(target.git_sha);
    const head = await git.head();
    const candidates = new Map(await migrationFiles(head));
    if (releaseSha && (await git.hasCommit(releaseSha))) for (const [name, oid] of await migrationFiles(releaseSha)) if (!candidates.has(name)) candidates.set(name, oid);
    let applied;
    try {
      applied = (await register.plan(trusted.ctx)).unknown_applied;
    } catch (error) {
      if (!(error instanceof RegisterError)) throw error;
      // Uten plan antas ALLE nyere migrasjoner anvendt: heller nekte en trygg rollback enn å tillate en utrygg.
      applied = [...candidates.keys()].filter((name) => !targetFiles.has(name));
      warn("migrasjonsplanen kan ikke leses: antar at alle nyere migrasjoner er anvendt");
    }
    const newer = applied.filter((name) => !targetFiles.has(name));
    const missing = newer.filter((name) => !candidates.has(name));
    if (missing.length > 0) throw new Refusal(["applied_migration_unknown"], missing);
    if (newer.length > 0) await scanSince(targetFiles, newer.sort().map((name) => ({ name, oid: candidates.get(name) })), "rollback_blocked_breaking_migration");
  }

  /**
   * Eierens vei ut når registeret ALDRI kan ta imot en ventende tilbakerulling: det kjenner ikke utgivelsen (f.eks. en database gjenopprettet fra før den ble planlagt). Kun registerets `release_unknown` for
   * nettopp den utgivelsen tillater fjerning; kjenner registeret den, eller kan det ikke spørres, beholdes posten.
   */
  async function discardPending({ releaseId, apply, confirm }) {
    const pending = state.pending();
    const entry = pending.find((e) => e.release_id === releaseId);
    if (!entry) throw new Refusal(["pending_entry_not_found"], ["ingen ventende tilbakerulling for utgivelsen (se «status»)"]);
    const { config } = await render(repoRoot, undefined);
    const local = localCopy();
    trusted.ctx = local ? await trustedContext(local.current, config.name, !apply) : null;
    if (trusted.ctx === null) throw new Refusal(["register_image_missing"], ["registeret kan ikke spørres (LKG-ens migrate-image eller commit mangler lokalt): posten beholdes"]);
    let unknown = false;
    try {
      await register.lkg(releaseId, apply ? confirm : undefined);
    } catch (error) {
      if (!(error instanceof RegisterError)) throw error;
      if (error.code === "confirm_mismatch") throw new Refusal(["confirm_mismatch"], ["--confirm må være nøyaktig tenant-id-en (ingenting er fjernet)"]);
      unknown = error.reasons.includes("release_unknown");
      if (!unknown) throw new Refusal([error.reasons[0] ?? error.code], ["registeret svarer ikke på om det kjenner utgivelsen: posten beholdes"]);
    }
    if (!unknown) throw new Refusal(["pending_rollback_recordable"], ["registeret kjenner utgivelsen og kan ta imot tilbakerullingen: kjør «rollback --apply» eller «deploy --apply»"]);
    if (!apply) {
      out(`tørrkjøring: registeret kjenner ikke utgivelsen ${releaseId}; posten fjernes med --apply --confirm <tenant_id>`);
      return EXIT.ok;
    }
    state.writePending(pending.filter((e) => e.release_id !== releaseId));
    tryWriteJournal(() => state.appendHistory({ op: "discard-pending", phase: "discarded", release_id: releaseId, git_sha: entry.git_sha, stage: null, code: "release_unknown" }));
    out(`fjernet den ventende tilbakerullingen av utgivelsen ${releaseId} (registeret kjenner den ikke); ført i history.jsonl`);
    warn(`commiten ${entry.git_sha} velges ikke lenger bort automatisk: kontroller registerets LKG («status») før neste utrulling eller rollback`);
    return EXIT.ok;
  }

  async function baseline({ apply, confirm, manualBaseline }) {
    assertNoUnfinished();
    const { head, project } = await headState();
    const headDir = await exportCommit(head, !apply);
    const rendered = await render(headDir, project);
    const services = servicesOf(rendered.config);
    const ctx = checkout(project);
    await assertPostgres(ctx, rendered.config);
    const states = await runningStates(ctx, services.longRunning);
    assertComposeFiles(states);
    const images = {};
    for (const { name, containers } of states) {
      if (containers.length === 0 || containers.some((c) => c === null || c.image !== containers[0].image)) throw new Refusal(["baseline_not_running"], [name]);
      images[name] = containers[0].image;
      // Utføreren sammenligner containerens image-id med `docker image inspect`: finnes den ikke i den formen, er grunnlinjen ubrukelig (bedre å si det nå).
      if ((await docker.imageId(images[name])) !== images[name]) throw new Refusal(["baseline_image_missing"], [name]);
    }
    for (const name of services.built.filter((s) => !services.longRunning.includes(s))) {
      images[name] = await docker.imageId(services.image(name));
      if (images[name] === null) throw new Refusal(["baseline_image_missing"], [name]);
    }
    const health = await waitHealthy(ctx, services.longRunning, images, { abortable: true });
    if (!health.ok) throw new Refusal(["baseline_unhealthy"], [health.detail ?? health.reason]);
    trusted.ctx = ctx;
    const plan = await asRefusal(() => register.plan(ctx));
    if (plan.pending.length > 0 || plan.unknown_applied.length > 0 || plan.checksum_mismatches.length > 0) {
      throw new Refusal(["baseline_database_mismatch"], ["databasen stemmer ikke med det kjørende imaget (ventende, ukjente eller endrede migrasjoner)"]);
    }
    const migrationHead = [...(await migrationFiles(head)).keys()].sort().at(-1);
    out(`grunnlinje for ${head}: ${Object.keys(images).sort().join(", ")}; du attesterer at de kjørende imagene er bygget fra denne commiten`);
    if (!apply) {
      out("tørrkjøring (ingenting er registrert); kjør med --apply --confirm <tenant_id>");
      return EXIT.ok;
    }
    const pending = state.pending();
    if (pending.length > 0) {
      await asRefusal(() => register.lkg(undefined, confirm));
      const left = await recordPending(pending, confirm);
      if (left.length > 0) throw unrecordedRefusal(left);
    }
    const manifest = { images, config_hash: configHash(rendered.canonical, state.salt()), migration_head: migrationHead };
    await asRefusal(() => register.recordManifest({ sha: head, health: "healthy", lkg: true, manualBaseline, manifest, confirm }));
    await tryTagLkg(services.built, images);
    tryWriteJournal(() => {
      state.writeLkg({ git_sha: head, release_id: null, ...manifest, recorded_at: new Date(now()).toISOString() }, confirm);
      state.writeRunning({ source: "baseline", release_id: null, git_sha: head, images, tenant: confirm });
      state.writeJournal({ op: "baseline", phase: "done", release_id: null, stage: null, git_sha: head });
    });
    out("registrert som last-known-good (attestert av eier, ikke gått gjennom trinnene)");
    out(`LKG ligger i registeret (kommer med i jarvis-dumpen i backup-settet); off-site: ${offsiteStatus(envFile, env)}`);
    return EXIT.ok;
  }

  async function status() {
    const journal = optionalState(() => state.journal(), "journalen");
    out(journal ? `siste operasjon: ${journal.op} i fasen ${journal.phase}${journal.code ? ` (${journal.code})` : ""}${journal.release_id ? `, utgivelse ${journal.release_id}` : ""}` : "siste operasjon: ingen");
    const local = localCopy();
    out(local ? `lokal LKG: ${local.current.git_sha}` : "lokal LKG: ingen");
    const current = optionalState(() => state.running(), "running-tilstanden");
    out(current ? `satt i drift av utføreren: ${current.git_sha} (${current.source}${current.release_id ? `, utgivelse ${current.release_id}` : ""})` : "satt i drift av utføreren: ukjent");
    if (current?.displaced) out(displacedHint(current.displaced));
    for (const entry of optionalState(() => state.pending(), "listen over uregistrerte tilbakerullinger") ?? []) {
      out(`uregistrert tilbakerulling: utgivelse ${entry.release_id} (${entry.git_sha}), årsak ${entry.reason}`);
    }
    const { config } = await render(repoRoot, undefined);
    const ctx = checkout(config.name);
    trusted.ctx = local ? await trustedContext(local.current, config.name, true) : null;
    let lkg = local?.current ?? null;
    if (trusted.ctx === null) out(`registeret: ikke lesbart (${local ? "register_image_missing" : "local_lkg_missing"})`);
    else {
      try {
        const answer = await register.lkg();
        lkg = answer.lkg ?? lkg;
        out(answer.lkg ? `registerets LKG: ${answer.lkg.git_sha}${answer.chain_ok ? "" : " - OBS: kjeden er ødelagt"}` : "registerets LKG: ingen");
      } catch (error) {
        if (!(error instanceof RegisterError)) throw error;
        out(`registeret: ikke lesbart (${error.reasons[0] ?? error.code})`);
      }
    }
    const services = servicesOf(config);
    for (const { name, containers } of await runningStates(ctx, services.longRunning)) {
      const shown = containers.map((c) => (c === null ? "ukjent" : `${c.status}/${c.health}${lkg ? (c.image === lkg.images?.[name] ? " (LKG)" : " (ikke LKG)") : ""}`)).join(", ");
      out(`  ${name}: ${shown === "" ? "ingen container" : shown}`);
    }
    out(`off-site: ${offsiteStatus(envFile, env)}`);
    return EXIT.ok;
  }

  const cleanup = () => {
    for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  };

  return { deploy, rollback, baseline, status, discardPending, cleanup, mayHaveSwitched: () => mayHaveSwitched };
}
