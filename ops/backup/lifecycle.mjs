#!/usr/bin/env node
/**
 * Backup-livssyklus (OPS2b): eier-startede kommandoer. Ingen Jarvis-komponent (verktøy, rute, jobb) kaller dette - kun eieren på verten.
 *
 *   catalog rebuild  --out DIR [--state-dir DIR] [--accept-lost-catalog] [--json]   gjenskaper `<state>/backup-catalog.jsonl` fra settene + statusen (overskriver aldri; med
 *                                                                                  flagget flyttes en ødelagt/nesten full katalog til side og beholdes)
 *   catalog repair   --out DIR [--state-dir DIR] [--json]                          fjerner KUN en halvskrevet siste linje (originalen beholdes som egen fil)
 *   catalog verify   --out DIR [--state-dir DIR] [--json]                          kontrollerer kjede, hode, manifest og filer (leser kun)
 *   catalog show     --out DIR [--state-dir DIR] [--json]                          restore-punktene og siste kjente gode sett (leser kun; spør off-site-målet om listen)
 *   offsite-retention plan   --out DIR [--state-dir DIR] [--json]                  viser hvilke off-site-sett som VILLE blitt slettet (sletter aldri)
 *   offsite-retention apply  --out DIR [--state-dir DIR] [--json]                  sletter dem (høyst taket, eldste først, aldri vernede) etter at nyeste fjernsett er verifisert
 *   key-check        --out DIR [--state-dir DIR] [--json]                          nøkkelhygiene: ligger privatnøkkelen sammen med backupene? er settene kryptert til riktig mottaker? (leser kun)
 *
 * Off-site-retensjonen krever JARVIS_BACKUP_OFFSITE_RETAIN_DAYS (og en off-site-adapter); uten den gjøres ingenting.
 *
 * Katalogen føres av tikket KUN med JARVIS_BACKUP_CATALOG=on; `catalog`-kommandoene fører/leser den alltid, `offsite-retention apply` kun når den er i bruk (flagg på eller filen finnes).
 * Hemmeligheter kommer kun fra miljøet - aldri argv.
 * Utdata er JSON. Exit-koder: 0 ok · 1 konfig/bruk · 2 kontrollen feilet · 3 opptatt (et annet tikk holder låsen) · 4 kan ikke avgjøres.
 * Se docs/runbooks/WPOPS2B_BACKUP_LIFECYCLE.md.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CATALOG_FILE, INVENTORY_FILE, headProblem, localFacts, openCatalogRecorder, openInventory, readCatalog, rebuildCatalog, repairCatalog, restorePoints, targetId, verifyCatalog
} from "./lib/catalog.mjs";
import { loadScheduleConfig } from "./lib/config.mjs";
import { ConfigError } from "./lib/env.mjs";
import { runKeyCheck } from "./lib/key-hygiene.mjs";
import { acquireLock } from "./lib/lock.mjs";
import { offsiteRetentionSection, runOffsiteRetention } from "./lib/offsite-retention.mjs";
import { LOCAL_MARKER, createOffsiteSink, prepareSetForOffsite } from "./lib/offsite.mjs";
import { makeRedactor } from "./lib/redact.mjs";
import { createLogger, listCompleteSets } from "./lib/schedule.mjs";
import { mergePeerVerifyReport, readPeerVerifyReport, readStatusFile, writeJsonAtomic } from "./lib/state.mjs";
import { UsageError, parseArgs } from "./schedule.mjs";

export const EXIT = Object.freeze({ OK: 0, USAGE: 1, CHECK_FAILED: 2, BUSY: 3, UNKNOWN: 4 });

const BASE_FLAGS = ["out", "state-dir"];
const SPEC = Object.freeze({
  "catalog rebuild": { value: BASE_FLAGS, bool: ["json", "verbose", "accept-lost-catalog"] },
  "catalog repair": { value: BASE_FLAGS, bool: ["json", "verbose"] },
  "catalog verify": { value: BASE_FLAGS, bool: ["json", "verbose"] },
  "catalog show": { value: BASE_FLAGS, bool: ["json", "verbose"] },
  "offsite-retention plan": { value: BASE_FLAGS, bool: ["json", "verbose"] },
  "offsite-retention apply": { value: BASE_FLAGS, bool: ["json", "verbose"] },
  "key-check": { value: BASE_FLAGS, bool: ["json", "verbose"] }
});
const USAGE = "usage: lifecycle.mjs catalog rebuild|repair|verify|show | offsite-retention plan|apply | key-check --out DIR ... (se filhodet)";

const print = (value) => console.log(JSON.stringify(value, null, 2));
const report = (command, exitCode, body) => {
  print({ command, ok: exitCode === EXIT.OK, exit_code: exitCode, ...body });
  return exitCode;
};

/** Konfig og avhengigheter felles for kommandoene. */
function context(command, argv, env, injected) {
  const flags = parseArgs(argv, SPEC[command]);
  const config = loadScheduleConfig({ out: flags.out, "state-dir": flags["state-dir"], roles: "offsite" }, env);
  const now = injected.now ?? (() => new Date());
  const redact = makeRedactor(env);
  const log = injected.log ?? createLogger({ redact, verbose: flags.verbose === true });
  return { flags, config, env, now, redact, log, injected, catalogFile: join(config.stateDir, CATALOG_FILE) };
}

/** Kjører `fn` under tikkets lås (ingen samtidig skriving/sletting); opptatt = exit 3 uten å gjøre noe. */
async function withLock(command, ctx, fn) {
  mkdirSync(ctx.config.stateDir, { recursive: true, mode: 0o700 });
  const lock = acquireLock(ctx.config.lockFile, { now: ctx.now, staleMs: ctx.config.lockStaleMs, log: ctx.log });
  if (!lock.acquired) return report(command, EXIT.BUSY, { reason: "busy", holder_pid: lock.holder?.pid ?? null });
  const beat = setInterval(() => void lock.touch(), 60_000);
  beat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    lock.release();
  }
}

/** Statusen uten å anta at den finnes/kan leses. `usable` = det er trygt å skrive hodet tilbake (vi oppretter aldri en statusfil). */
function loadStatus(ctx) {
  const read = readStatusFile(ctx.config.statusFile);
  if (read.problem !== null) ctx.log("warn", "status_file_unusable", { problem: read.problem, note: "katalogens hode kan ikke sammenlignes eller oppdateres" });
  return { status: read.status, usable: read.existed && read.problem === null };
}

const completeSets = (ctx) => listCompleteSets(ctx.config.out, { nowMs: ctx.now().getTime() });

/** Off-site-adapteren kommandoene bruker (testene injiserer en). */
const offsiteSink = (ctx) => ctx.injected.sink ?? createOffsiteSink(ctx.config.offsite, { redact: ctx.redact, sourceDir: ctx.config.out, stateDir: ctx.config.stateDir });

/** Det off-site-målet viser NÅ (kun lesing), eller null når det ikke er satt opp eller ikke kan leses: da vises ingen punkt som finnes bare off-site som tilgjengelige. */
async function liveOffsiteNames(ctx) {
  if (ctx.injected.sink === undefined && ctx.config.offsite === null) return null;
  try {
    return new Set(await offsiteSink(ctx).list());
  } catch (err) {
    ctx.log("warn", "offsite_list_failed", { code: err?.code ?? "offsite_failed" });
    return null;
  }
}

async function catalogRebuild(ctx) {
  return withLock("catalog rebuild", ctx, async () => {
    const { status, usable } = loadStatus(ctx);
    const acceptLost = ctx.flags["accept-lost-catalog"] === true;
    const result = rebuildCatalog({
      file: ctx.catalogFile, head: status.catalog_head ?? null, outDir: ctx.config.out, sets: completeSets(ctx), status, peerReport: readPeerVerifyReport(ctx.config.stateDir),
      now: ctx.now, log: ctx.log, acceptLost
    });
    // Bygde en akseptert gjenoppbygging en TOM katalog, fjernes det gamle hodet (ellers manglet katalogen for alltid).
    if (usable && (result.head !== null || (result.ok && acceptLost && status.catalog_head !== undefined))) {
      if (result.head === null) delete status.catalog_head;
      else status.catalog_head = result.head;
      writeJsonAtomic(ctx.config.statusFile, status, { mode: 0o600, dirMode: 0o700 });
    }
    return report("catalog rebuild", result.ok ? EXIT.OK : EXIT.CHECK_FAILED, {
      reason: result.reason, created: result.created, head_seq: result.head?.seq ?? null, previous_head_seq: result.previous_head?.seq ?? null,
      preserved: result.preserved, problems: result.problems, warnings: result.warnings, catalog_enabled: ctx.config.catalog
    });
  });
}

/** KUN en halvskrevet siste linje (krasj midt i en skriving): originalen beholdes, og linjene før stumpen - hele historikken - står uendret. Alt annet nektes og endrer ingenting. */
async function catalogRepair(ctx) {
  return withLock("catalog repair", ctx, async () => {
    const { status } = loadStatus(ctx);
    const result = repairCatalog({ file: ctx.catalogFile, head: status.catalog_head ?? null, now: ctx.now });
    return report("catalog repair", result.ok ? EXIT.OK : EXIT.CHECK_FAILED, {
      reason: result.reason, repaired: result.repaired, dropped_bytes: result.dropped_bytes, preserved: result.preserved, catalog_enabled: ctx.config.catalog
    });
  });
}

async function catalogVerify(ctx) {
  const { status } = loadStatus(ctx); // leses FØR katalogen: en tilføying underveis gjør katalogen lengre enn hodet (lov)
  const offsite = await liveOffsiteNames(ctx);
  const result = await verifyCatalog({ file: ctx.catalogFile, head: status.catalog_head ?? null, outDir: ctx.config.out, sets: completeSets(ctx), offsite });
  return report("catalog verify", result.ok ? EXIT.OK : EXIT.CHECK_FAILED, { ...result, offsite_checked: offsite !== null, catalog_enabled: ctx.config.catalog });
}

/** Restore-punktene slik katalogen, disken og off-site-målet ser ut (rask: ingen filhashing - bruk `verify` for det). */
async function catalogShow(ctx) {
  const { status } = loadStatus(ctx);
  const read = readCatalog(ctx.catalogFile);
  const problems = read.problems.map((p) => p.code);
  if (problems.length === 0) {
    const atHead = !read.exists ? "catalog_missing" : headProblem(read.entries, status.catalog_head ?? null);
    if (atHead !== null) problems.push(atHead);
  }
  const entries = problems.length === 0 ? read.entries : [];
  const sets = completeSets(ctx);
  const offsite = await liveOffsiteNames(ctx);
  const points = restorePoints(entries, { local: localFacts(ctx.config.out, entries.map((e) => e.set), sets), offsite });
  return report("catalog show", problems.length === 0 ? EXIT.OK : EXIT.CHECK_FAILED, {
    reason: problems[0] ?? null, entries: entries.length, head_seq: entries.at(-1)?.seq ?? null, offsite_checked: offsite !== null,
    restore_points: points.map((p) => ({
      set: p.set, created_at: p.created_at, manifest_sha256: p.manifest_sha256, schema_head: p.schema_head, files: p.files, local: p.local,
      offsite_confirmed_at: p.offsite.confirmed_at, offsite_pruned: p.offsite.pruned, offsite_state: p.offsite_state, verification: p.verification,
      last_verified_at: p.last_verified?.at ?? null, intact: p.intact, available: p.available, last_known_good: p.last_known_good, lkg_offsite: p.lkg_offsite
    })),
    last_known_good: points.find((p) => p.last_known_good)?.set ?? null, lkg_offsite: points.find((p) => p.lkg_offsite)?.set ?? null, catalog_enabled: ctx.config.catalog
  });
}

const RETENTION_EXIT = Object.freeze({ ok: EXIT.OK, planned: EXIT.OK, paused: EXIT.UNKNOWN, failed: EXIT.CHECK_FAILED, unsupported: EXIT.USAGE });

/** Off-site-retensjon. Uten fullstendig konfig gjøres INGENTING. `apply` kjører under tikkets lås og fører katalogen + statusseksjonen (aldri en ny statusfil). */
async function offsiteRetention(command, mode, ctx) {
  const { config, env, now, redact, injected } = ctx;
  if (config.offsiteRetentionError !== null) return report(command, EXIT.USAGE, { reason: "offsite_retention_config_invalid", error: redact(config.offsiteRetentionError, 300) });
  if (config.offsiteRetention === null) return report(command, EXIT.USAGE, { reason: "not_configured", note: "JARVIS_BACKUP_OFFSITE_RETAIN_DAYS er ikke satt: ingenting slettes" });
  if (config.offsiteError !== null) return report(command, EXIT.USAGE, { reason: "offsite_config_invalid", error: redact(config.offsiteError, 300) });
  if (config.offsite === null) return report(command, EXIT.USAGE, { reason: "offsite_not_configured" });
  // Uten PRUNE=apply i miljøet ville neste tikk (i plan-modus) etterfylt de slettede settene: nekt heller enn å gi en overraskende reversering.
  if (mode === "apply" && config.offsiteRetention.mode !== "apply") return report(command, EXIT.USAGE, { reason: "prune_mode_plan", note: "sett JARVIS_BACKUP_OFFSITE_PRUNE=apply i .env først (ellers etterfyller neste tikk det du sletter)" });
  const { status, usable } = loadStatus(ctx);
  const peerReport = readPeerVerifyReport(config.stateDir);
  mergePeerVerifyReport(status, peerReport, now()); // en feilet verifisering fra PC-en skal pause slettingen her også
  const sink = offsiteSink(ctx);
  const sets = completeSets(ctx);
  // Katalogen føres kun når den er i bruk (flagget på, eller filen finnes fra før): en retensjonskjøring skal aldri starte en ny katalog ved et uhell.
  const catalogInUse = config.catalog === true || existsSync(ctx.catalogFile);
  const recorder = mode === "apply" && usable && catalogInUse
    ? openCatalogRecorder({ file: ctx.catalogFile, head: status.catalog_head ?? null, log: ctx.log, now, onHead: (head) => { status.catalog_head = head; } })
    : null;
  recorder?.sync(status, sets);
  recorder?.peerVerdict(peerReport, now().getTime()); // FØR vurderingen under: et feilet sett skal aldri vernes som «siste kjente gode»
  // Oversikten over målet (restore-punktene bruker den) oppdateres kun av `apply` (under låsen) og kun når katalogen er i bruk.
  const inventory = openInventory({ file: join(config.stateDir, INVENTORY_FILE), target: mode === "apply" && catalogInUse ? targetId(config.offsite) : null, now, log: ctx.log });
  const result = await runOffsiteRetention({
    retention: { ...config.offsiteRetention, mode }, sink, status, statusUsable: usable, localSets: sets, catalogFile: ctx.catalogFile, outDir: config.out,
    intervalMs: config.intervalMs, now, log: ctx.log,
    prepare: (dir) => (injected.prepareSet ?? prepareSetForOffsite)(dir, { recipient: env.JARVIS_BACKUP_AGE_RECIPIENT }),
    onListed: inventory.listed,
    onRemoved: (name) => {
      inventory.mark(name, false);
      recorder?.prunedOffsite(name, sink.adapter);
    }
  });
  if (mode === "apply" && usable) {
    status.offsite_retention = offsiteRetentionSection(status.offsite_retention, result, { mode, at: now().toISOString() });
    writeJsonAtomic(config.statusFile, status, { mode: 0o600, dirMode: 0o700 });
  }
  return report(command, RETENTION_EXIT[result.state], {
    mode, state: result.state, reason: result.code, candidates: result.candidates, selected: result.selected, removed: result.removed,
    retain_days: config.offsiteRetention.retainDays, keep_newest: config.offsiteRetention.keepNewest
  });
}

/** Nøkkelhygiene (kun lesing). Exit: 0 alt i orden · 2 nøkkel funnet/feil mottaker · 4 kan ikke avgjøres. Utdata: lukkede ord og tall, aldri stier/navn/innhold. */
async function keyCheck(ctx) {
  const { config, env, redact, injected } = ctx;
  const locations = [{ location: "backup", dir: config.out }];
  if (config.stateDir !== config.out) locations.push({ location: "state", dir: config.stateDir });
  if (config.exportDir !== null) locations.push({ location: "export", dir: config.exportDir });
  const localSink = config.offsite?.adapter === "local";
  if (localSink) locations.push({ location: "offsite_local", dir: config.offsite.dir, marker: LOCAL_MARKER });
  const remoteSink = config.offsite !== null && !localSink ? injected.sink ?? createOffsiteSink(config.offsite, { redact, sourceDir: config.out }) : null;
  const result = await runKeyCheck({
    locations, remoteSink, unreadableOffsite: config.offsiteError !== null, identityFile: config.verify.identityFile,
    recipient: env.JARVIS_BACKUP_AGE_RECIPIENT, sets: completeSets(ctx)
  });
  const bad = result.key_colocation === "detected" || result.recipient_check === "mismatch";
  const open = result.key_colocation === "unknown" || result.recipient_check === "unknown";
  return report("key-check", bad ? EXIT.CHECK_FAILED : open ? EXIT.UNKNOWN : EXIT.OK, result);
}

const COMMANDS = Object.freeze({
  "key-check": keyCheck,
  "catalog rebuild": catalogRebuild,
  "catalog repair": catalogRepair,
  "catalog verify": catalogVerify,
  "catalog show": catalogShow,
  "offsite-retention plan": (ctx) => offsiteRetention("offsite-retention plan", "plan", ctx),
  "offsite-retention apply": (ctx) => withLock("offsite-retention apply", ctx, () => offsiteRetention("offsite-retention apply", "apply", ctx))
});

export async function main(argv = process.argv.slice(2), env = process.env, injected = {}) {
  const single = argv[0] === "key-check"; // eneste kommando uten underkommando
  const command = single ? "key-check" : `${argv[0]} ${argv[1]}`;
  const rest = argv.slice(single ? 1 : 2);
  try {
    if (!Object.hasOwn(COMMANDS, command)) {
      console.error(USAGE);
      return EXIT.USAGE;
    }
    return await COMMANDS[command](context(command, rest, env, injected));
  } catch (err) {
    const redact = makeRedactor(env);
    const kind = err instanceof ConfigError || err instanceof UsageError ? "konfig" : "intern feil";
    createLogger({ redact })("error", "lifecycle_aborted", { kind, error: String(err?.message ?? err).slice(0, 400) });
    return EXIT.USAGE;
  }
}

// D-372: sammenlign file://-URL-er (Windows ga ellers `main()` som aldri kjørte og en falsk grønn exit 0).
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(`[lifecycle] FEILET: ${String(err?.message ?? err).slice(0, 400)}`);
    process.exitCode = EXIT.USAGE;
  });
}
