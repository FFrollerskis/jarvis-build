#!/usr/bin/env node
// WP-FT: CLI-inngang til adgangsporten for finjustering. Leser config og en evidensfil, skriver dommen på norsk og avslutter. Starter og aktiverer ingenting, og skriver aldri innholdet i evidensfila ut.
//   node ops/acceptance/finetune-admission-cli.mjs --family <oppgavefamilie> --evidence <fil.json> [--json]
// Exit: 0 = klar for eierens beslutning (aldri «start»), 1 = ikke adgang, 2 = bruksfeil eller ulesbar fil.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { finetuneAdmissionVerdict } from "./finetune-admission.mjs";

const USAGE = "Bruk: node ops/acceptance/finetune-admission-cli.mjs --family <oppgavefamilie> --evidence <fil.json> [--json]";
const CONFIG = fileURLToPath(new URL("../../config/learning/finetune-admission.json", import.meta.url));

function parseArgs(argv) {
  const args = { family: undefined, evidence: undefined, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--json") args.json = true;
    else if (argv[i] === "--family" && argv[i + 1] !== undefined) args.family = argv[(i += 1)];
    else if (argv[i] === "--evidence" && argv[i + 1] !== undefined) args.evidence = argv[(i += 1)];
    else return null;
  }
  return args.family === undefined || args.evidence === undefined ? null : args;
}

/** Feilmeldingen fra JSON-parseren kan gjengi innholdet i fila, så den skrives aldri ut. */
function readJson(path) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    return { ok: false, value: undefined };
  }
}

export function main(argv) {
  const args = parseArgs(argv);
  if (args === null) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const config = readJson(CONFIG);
  const evidence = readJson(args.evidence);
  if (!config.ok || !evidence.ok) {
    process.stderr.write(`Kan ikke lese ${config.ok ? "evidensfilen" : "configen"}: finnes ikke eller er ugyldig JSON.\n`);
    return 2;
  }
  const verdict = finetuneAdmissionVerdict(args.family, evidence.value, config.value, new Date());
  if (args.json) process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  else {
    const lines = [`Adgangsport for finjustering: ${verdict.admissible ? "KLAR FOR EIERENS BESLUTNING" : "IKKE ADGANG"}`, verdict.message_no];
    lines.push(...verdict.missing.map((m) => ` - ${m.label_no}`));
    lines.push("Aktivering: nei. Ingenting er startet; en navngitt eierbeslutning kreves.");
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  return verdict.admissible ? 0 : 1;
}

/** Sammenligner ekte stier, så en symlink i stien ikke gjør CLI-en til en stille no-op med exit 0. */
function isEntrypoint() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// `process.exitCode` (ikke `process.exit`) så all utskrift tømmes før avslutning.
if (isEntrypoint()) process.exitCode = main(process.argv.slice(2));
