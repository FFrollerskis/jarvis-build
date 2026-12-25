#!/usr/bin/env node
/**
 * WP-OPS2b (B2): lager `ops/ci/ci.yml.proposed` av `.github/workflows/ci.yml` + `config/ci/gates.json` + `config/ci/pins.json`. Rører ALDRI `.github/`.
 *
 *   node ops/ci/propose-ci.mjs            skriver forslaget til stdout
 *   node ops/ci/propose-ci.mjs --write    skriver ops/ci/ci.yml.proposed
 *   node ops/ci/propose-ci.mjs --check    exit 0 hvis forslaget er avledet av dagens ci.yml (eller ci.yml allerede ER forslaget), 1 hvis det er foreldet, 2 ved bruksfeil
 *
 * Forslaget kjører ikke i GitHub Actions før eieren selv kopierer det til `.github/workflows/ci.yml` (en beskyttet sti) og slår Actions på. Se docs/runbooks/WPOPS2B_CI_GATES.md.
 * Logikken ligger i lib/propose-cli.mjs; inngangen er bevisst ubetinget (se run-gates.mjs).
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "./lib/propose-cli.mjs";

process.exitCode = main(process.argv.slice(2), { root: resolve(dirname(fileURLToPath(import.meta.url)), "..", "..") });
