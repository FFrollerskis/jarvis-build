import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * PCFIX1: api og worker kjører med skrivebeskyttet rotfs, så sporfilen må ligge på containerens tmpfs. Koden leser `JARVIS_TRACE_FILE` (se wpb4-claude-budget-wiring.test.ts);
 * her holdes compose-siden fast: begge tjenestene får en sti under en tmpfs de faktisk monterer.
 */
const compose = readFileSync(new URL("../../../infra/local/docker-compose.yml", import.meta.url), "utf8");

/** Tjenestens blokk: fra `  <navn>:` til neste linje med samme innrykk. */
function serviceBlock(name: string): string {
  const start = compose.indexOf(`\n  ${name}:\n`);
  expect(start, `fant ikke tjenesten ${name}`).toBeGreaterThan(0);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe("sporfilen i compose", () => {
  const hardening = /x-hardening: &hardening\n(?: {2}.*\n)+/.exec(compose)?.[0] ?? "";

  it("x-hardening: skrivebeskyttet rotfs med tmpfs på /tmp", () => {
    expect(hardening).toContain("read_only: true");
    expect(hardening).toMatch(/tmpfs: \["\/tmp:rw/);
  });

  it.each(["api", "worker"])("%s: bruker herdingen og setter JARVIS_TRACE_FILE under /tmp", (name) => {
    const block = serviceBlock(name);
    expect(block).toContain("<<: *hardening");
    expect(block).not.toMatch(/\n {4}(?:read_only|tmpfs):/); // ingen lokal overstyring av herdingen
    expect(block).toMatch(/\n {6}JARVIS_TRACE_FILE: "\/tmp\/[A-Za-z0-9._-]+\.jsonl"\n/);
  });
});
