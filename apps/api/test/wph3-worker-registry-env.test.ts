import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { NEVER_IN_RUNTIME, SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { WORKER_REGISTRY_ENV, WORKER_REGISTRY_FLAG } from "../src/worker-registry-wiring.ts";

/**
 * WP-H3: FLAGGET OG DET VALGFRIE OPPSETTET NÅR BÅDE API- OG WORKER-CONTAINEREN. Compose sender KUN de miljøvariablene manifestet (`infra/local/service-env.mjs`) lister: en verdi i `.env` som ikke står der når aldri containeren,
 * og `JARVIS_WORKER_REGISTRY=on` ville vært stille virkningsløst (env-drift-vakten ser bare bokstavelige `process.env[...]`-lesinger, ikke navn som leses via konstanter). Mønster: `wph1-control-env.test.ts`, men registeret
 * kjører i to prosesser (API/worker-parity), så hver variabel står i BEGGE tjenestenes manifest og compose har nøyaktig én videresendingslinje per tjeneste.
 * WP-EV8: FLAGGET (ikke intervall, stier eller bygg) når i tillegg `migrate`, der eierens utgivelses-CLI leser hjerteslagene til de utvidede tjenestemålene (den skriver dem aldri).
 */
const COMPOSE = readFileSync(fileURLToPath(new URL("../../../infra/local/docker-compose.yml", import.meta.url)), "utf8");

/** Linjene i den genererte `environment:`-blokken til én tjeneste (fra markørkommentaren til siste linje med seks mellomrom). */
function envBlock(service: string): string[] {
  const lines = COMPOSE.split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith(`# GENERERT fra infra/local/service-env.mjs (SERVICE_ENV.${service})`));
  expect(start, `markør for ${service}`).toBeGreaterThan(-1);
  let end = start + 1;
  while (end < lines.length && /^ {6}\S/.test(lines[end]!)) end += 1;
  return lines.slice(start + 1, end).map((l) => l.trim());
}

const REGISTRY_ENV: string[] = [WORKER_REGISTRY_FLAG, WORKER_REGISTRY_ENV.intervalMs, WORKER_REGISTRY_ENV.diskPaths];
const BUILD_ENV = WORKER_REGISTRY_ENV.build;

describe("worker-registerets flagg og oppsett når api- og worker-containeren", () => {
  it("navnene er de forventede (ingen ny bygg-variabel: commit-feltet leses fra den eksisterende JARVIS_BUILD_SHA)", () => {
    expect(WORKER_REGISTRY_FLAG).toBe("JARVIS_WORKER_REGISTRY");
    expect(REGISTRY_ENV).toEqual(["JARVIS_WORKER_REGISTRY", "JARVIS_WORKER_REGISTRY_INTERVAL_MS", "JARVIS_DISK_PROBE_PATHS"]);
    expect(BUILD_ENV).toBe("JARVIS_BUILD_SHA");
  });

  it("hver variabel står i SERVICE_ENV.api OG SERVICE_ENV.worker - og ikke i voice eller browser; migrate får KUN flagget (utgivelses-CLI-en leser hjerteslagene)", () => {
    for (const name of [...REGISTRY_ENV, BUILD_ENV]) {
      for (const service of ["api", "worker"] as const) expect(SERVICE_ENV[service], `${service}:${name}`).toContain(name);
      for (const service of ["voice", "browser"] as const) expect(SERVICE_ENV[service], `${service}:${name}`).not.toContain(name);
    }
    expect(SERVICE_ENV.migrate).toContain(WORKER_REGISTRY_FLAG);
    for (const name of [WORKER_REGISTRY_ENV.intervalMs, WORKER_REGISTRY_ENV.diskPaths, BUILD_ENV]) expect(SERVICE_ENV.migrate, `migrate:${name}`).not.toContain(name);
    expect(envBlock("migrate").filter((l) => l.startsWith(`${WORKER_REGISTRY_FLAG}:`))).toEqual([`${WORKER_REGISTRY_FLAG}: "\${${WORKER_REGISTRY_FLAG}:-}"`]);
  });

  it("compose har nøyaktig én videresendingslinje per variabel i HVER av api- og worker-blokken (tom standard = AV), generert fra manifestet", () => {
    for (const service of ["api", "worker"] as const) {
      const block = envBlock(service);
      for (const name of [...REGISTRY_ENV, BUILD_ENV]) {
        const lines = block.filter((l) => l.startsWith(`${name}:`));
        expect(lines, `${service}:${name}`).toHaveLength(1);
        expect(lines[0], `${service}:${name}`).toBe(`${name}: "\${${name}:-}"`);
      }
    }
  });

  it("ingenting av dette er en hemmelighet (kun en bryter, et intervall, etiketter med stier og en commit): ingen står i listen over det som aldri skal inn i en runtime-tjeneste", () => {
    for (const name of [...REGISTRY_ENV, BUILD_ENV]) expect(NEVER_IN_RUNTIME, name).not.toContain(name);
  });
});
