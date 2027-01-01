import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-OPS2b: ingen ny HTTP-flate. CI-portene, forslaget til `ci.yml` og avhengighetskontrollen er rene kommandolinjeverktøy som leser filer og kjører underprosesser: ingen server, ingen klient,
 * ingen rute, ingen socket. Vakten skanner ikke-test-kildene i `ops/ci`, `config/ci`, `ops/evolution` og `ops/supply` etter konstruksjoner som ville åpnet en slik flate. Skanningen er bevisst streng (også kommentarer):
 * trenger en senere endring noe av dette, skal det være en bevisst beslutning med egen rute-/trusselvurdering, ikke noe som glir inn.
 *
 * ÉTT unntak (WP-EV7, egen beslutning): porten `supply-risk` må slå opp nye pakker i det offentlige npm-registeret. Klienten er én fil bak `RegistrySource`, bare `fetch` er unntatt, og fila kan bare
 * snakke med det faste registeret (egen test under). Trusselvurdering: docs/runbooks/WPEV7_SUPPLY_CHAIN.md.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCOPE = ["ops/ci", "config/ci", "ops/evolution", "ops/supply"];
const ALLOWED = Object.freeze({ "ops/supply/registry-fetch.ts": ["fetch("] });
const SOURCE_EXT = /\.(?:mjs|cjs|js|ts|mts|cts|tsx|jsx)$/;
const SKIP_DIRS = new Set(["test", "tests", "node_modules", "out", "dist"]);

const MODULES = "(?:https?|http2|net|tls|dgram|dns|cluster|worker_threads|inspector)";
const FRAMEWORKS = "(?:express|fastify|koa|hono|restify|undici|node-fetch|cross-fetch|axios|got|superagent|ws|socket\\.io|@hono/[^\"'`]+|@nestjs/[^\"'`]+|@fastify/[^\"'`]+)";
export const SURFACE = Object.freeze([
  ["createServer(", /\bcreateServer\s*\(/],
  ["node-nettverksmodul", new RegExp(`(?:from\\s+|require\\(\\s*|import\\(\\s*|import\\s+)["'\`](?:node:)?${MODULES}["'\`]`)],
  [".listen(", /\.listen\s*\(/],
  ["fetch(", /(?<![\w.$-])fetch\s*\(/],
  ["XMLHttpRequest", /\bXMLHttpRequest\b/],
  ["WebSocket", /\bWebSocket(?:Server)?\b/],
  ["EventSource", /\bEventSource\b/],
  ["http-rammeverk/klient", new RegExp(`(?:from\\s+|require\\(\\s*|import\\(\\s*|import\\s+)["'\`]${FRAMEWORKS}["'\`]`)],
  ["rute-registrering", /\b(?:app|router|server|fastify|api)\.(?:get|post|put|patch|delete|all|route|use|register)\s*\(\s*["'`]\//]
]);

/** Treff (`regelnavn`) for en kildetekst. */
export function surfaceHits(text) {
  return SURFACE.filter(([, re]) => re.test(text)).map(([name]) => name);
}

function sourcesUnder(rel) {
  const out = [];
  for (const entry of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...sourcesUnder(path));
    } else if (SOURCE_EXT.test(entry.name)) out.push(path);
  }
  return out;
}

describe("ingen HTTP-flate i ops/ci, config/ci, ops/evolution og ops/supply", () => {
  const files = SCOPE.flatMap(sourcesUnder).sort();

  it("skanningen ser de forventede kildene (ikke en tom liste)", () => {
    expect(files.length).toBeGreaterThanOrEqual(15);
    for (const f of ["ops/ci/run-gates.mjs", "ops/ci/propose-ci.mjs", "ops/ci/lib/runner.mjs", "ops/ci/lib/workflow.mjs", "ops/ci/lib/ci-proposal.mjs", "ops/evolution/dependency-check.ts", "ops/evolution/supply-files.ts", "ops/supply/risk.ts", "ops/supply/sbom.ts", "ops/supply/registry-fetch.ts"]) expect(files).toContain(f);
    expect(files.some((f) => f.includes("/test/"))).toBe(false);
  });

  it("ingen kilde har en server-, klient-, socket- eller rutekonstruksjon (utenom det ene navngitte unntaket)", () => {
    const found = files.flatMap((f) => surfaceHits(readFileSync(join(ROOT, f), "utf8")).filter((hit) => !(ALLOWED[f] ?? []).includes(hit)).map((hit) => `${f}: ${hit}`));
    expect(found).toEqual([]);
  });

  it("unntaket brukes faktisk, og klienten kan bare snakke med det faste registeret uten omdirigering", () => {
    for (const [file, hits] of Object.entries(ALLOWED)) expect(surfaceHits(readFileSync(join(ROOT, file), "utf8")), file).toEqual(hits);
    const client = readFileSync(join(ROOT, "ops/supply/registry-fetch.ts"), "utf8");
    expect([...client.matchAll(/https?:\/\/[^"'`\s)]+/g)].map((m) => m[0])).toEqual(["https://registry.npmjs.org"]);
    expect([...client.matchAll(/\bcall\(([^,]+),/g)].map((m) => m[1])).toEqual(["url"]);
    expect([...client.matchAll(/\brequest\(([^,]+),/g)].map((m) => m[1]).every((url) => url.startsWith("`${REGISTRY}/"))).toBe(true);
    expect(client).toContain('redirect: "error"');
  });

  it("config/ci er ren data (kun JSON): ingen kjørbar kode kan gjemme seg der", () => {
    const names = readdirSync(join(ROOT, "config/ci"));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name.endsWith(".json"), name).toBe(true);
    expect(files.filter((f) => f.startsWith("config/ci/"))).toEqual([]);
  });

  it("ingen av mappene har en egen package.json med avhengigheter (ingen ny avhengighet kommer inn bak ryggen)", () => {
    for (const dir of SCOPE) expect(readdirSync(join(ROOT, dir)).includes("package.json"), dir).toBe(false);
  });
});

describe("skanneren selv (positive og negative kontroller)", () => {
  it.each([
    ['import { createServer } from "node:http";\nconst s = createServer(handler);', ["createServer(", "node-nettverksmodul"]],
    ['import net from "net";', ["node-nettverksmodul"]],
    ['const tls = require("node:tls");', ["node-nettverksmodul"]],
    ['const dns = await import("dns");', ["node-nettverksmodul"]],
    ["server.listen(8080);", [".listen("]],
    ["const r = await fetch(url);", ["fetch("]],
    ["const x = new XMLHttpRequest();", ["XMLHttpRequest"]],
    ["const ws = new WebSocket(url);", ["WebSocket"]],
    ["const es = new EventSource(url);", ["EventSource"]],
    ['import express from "express";', ["http-rammeverk/klient"]],
    ['import axios from "axios";', ["http-rammeverk/klient"]],
    ['import { Hono } from "hono";', ["http-rammeverk/klient"]],
    ['import { x } from "@fastify/cors";', ["http-rammeverk/klient"]],
    ['app.get("/health", (req, res) => res.end());', ["rute-registrering"]],
    ["router.post(`/x`, h);", ["rute-registrering"]]
  ])("%j gir treff %j", (text, expected) => {
    const hits = surfaceHits(text);
    for (const name of expected) expect(hits, text).toContain(name);
  });

  it.each([
    ["git fetch-depth: 0 står i en tekst"],
    ['const argv = ["git", "fetch", "--depth", "1"];'],
    ["const fetchDepth = 0; // fetch-depth"],
    ['import { spawn } from "node:child_process";'],
    ['import { readFileSync } from "node:fs";'],
    ['import path from "node:path";'],
    ["const dnsName = 'example.invalid';"],
    ["result.fetch_count = 1;"],
    ["cache.get(key);"]
  ])("%j gir ingen treff", (text) => {
    expect(surfaceHits(text)).toEqual([]);
  });
});
