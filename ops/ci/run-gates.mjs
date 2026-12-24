#!/usr/bin/env node
/**
 * WP-OPS2b del B: `pnpm ci:gates`. Kjører portene i `config/ci/gates.json` lokalt og (når eieren slår Actions på) i CI med SAMME definisjon.
 * I CI startes den med `node ops/ci/run-gates.mjs`, ALDRI gjennom pnpm (pnpm laster PR-ens `.pnpmfile.cjs`/`.npmrc` ved hver kommando og legger `node_modules/.bin` først i PATH), og uten avhengigheter.
 * Se docs/runbooks/WPOPS2B_CI_GATES.md. Exit: 0 grønn · 1 feil · 2 bruksfeil · 3 INCOMPLETE (aldri grønn).
 * Inngangen er bevisst ubetinget (ingen «kjøres direkte?»-sjekk): en slik sjekk kan feile stille via symlink og gi exit 0 uten å ha kjørt noe.
 */
import { main } from "./lib/cli.mjs";

process.exitCode = await main(process.argv.slice(2));
