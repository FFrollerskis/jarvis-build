#!/usr/bin/env node
/**
 * WP-OPS2b del B: `node ops/ci/check-tools.mjs <program> [<program>...]` kontrollerer at hvert program finnes på PATH (uten å kjøre det).
 * Exit: 0 = alle finnes; 1 = minst ett mangler; 2 = bruksfeil. Skriver kun programnavn (aldri stier). Porten `backup-tooling-present` i `config/ci/gates.json` bruker den.
 * Programnavnene står i manifestet (ikke her), så dette skriptet er generisk og nevner ingen konkrete verktøy.
 */
import { findOnPath } from "./lib/needs.mjs";

const names = process.argv.slice(2);
if (names.length === 0 || names.some((n) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/.test(n))) {
  console.error("Bruk: node ops/ci/check-tools.mjs <program> [<program>...]   (programnavn uten sti)");
  process.exitCode = 2;
} else {
  const missing = [];
  for (const name of names) {
    const found = findOnPath(name) !== null;
    console.log(`${found ? "ok     " : "MANGLER"} ${name}`);
    if (!found) missing.push(name);
  }
  if (missing.length > 0) console.error(`mangler: ${missing.join(", ")}`);
  process.exitCode = missing.length === 0 ? 0 : 1;
}
