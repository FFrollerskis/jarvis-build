// Felles testhjelpere for ops/crm (WP-JX4a). Ingen hemmeligheter i filen: hemmelighetslignende strenger bygges SAMMENSATT ved kjøring, og alle syntetiske mapper lages i en midlertidig katalog utenfor repoet.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, loadSharedScanner } from "../crm-common.mjs";
import { buildInventory } from "../crm-inventory.mjs";

export const OPS_CRM = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = resolve(OPS_CRM, "..", "..");
export const CLI = Object.freeze({ inventory: join(OPS_CRM, "crm-inventory.mjs"), gate: join(OPS_CRM, "crm-import-gate.mjs"), report: join(OPS_CRM, "crm-report.mjs") });

let scannerPromise;
/** Den delte skanneren (lastet én gang). Testene feiler høyt hvis den ikke kan lastes. */
export async function getScanner() {
  scannerPromise ??= loadSharedScanner();
  const s = await scannerPromise;
  if (s === null) throw new Error("den delte skanneren kunne ikke lastes");
  return s;
}

// ---- hemmelighetslignende verdier, bygget ved kjøring (aldri som bokstav i en fil)
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
/** Deterministisk «tilfeldig» streng fra et frø (samme frø gir samme streng; ulike frø gir ulike). */
export function pseudo(n, seed, alphabet = ALNUM) {
  let x = (seed * 2654435761 + 12345) >>> 0;
  let out = "";
  for (let i = 0; i < n; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out += alphabet[(x >>> 8) % alphabet.length];
  }
  return out;
}
export const githubToken = (seed = 1) => `${"gh"}${"p_"}${pseudo(36, seed)}`;
export const awsKeyId = (seed = 1) => `${"AK"}${"IA"}${pseudo(16, seed, UPPER)}`;
export const pemBlock = (seed = 1) => [`-----BEGIN ${"RSA PRIVATE KEY"}-----`, pseudo(64, seed), pseudo(64, seed + 1), `-----END ${"RSA PRIVATE KEY"}-----`].join("\n");
export const namedSecretLine = (seed = 1) => `${"DB_PASS"}${"WORD"}=${pseudo(14, seed)}`;
/** Alle hemmelighetsverdiene en test planter: hver av dem skal ALDRI stå i noen utdata. */
export function plantedSecrets(seed = 1) {
  return { token: githubToken(seed), aws: awsKeyId(seed + 10), pem: pemBlock(seed + 20), named: namedSecretLine(seed + 30) };
}

// ---- syntetiske mapper
/** Oppretter en midlertidig basemappe med `src/` (kilden) og gir stiene. `cleanup()` fjerner hele treet. */
export function makeWorkspace(label = "crm") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `jx4a-${label}-`)));
  const src = join(base, "src-crm");
  mkdirSync(src, { recursive: true });
  return {
    base,
    src,
    out: (name = "out") => join(base, name),
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    }
  };
}

/** Skriver filer (relativ sti -> innhold som tekst eller Buffer) under `root`, i oppgitt rekkefølge. */
export function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}
export const link = (target, path) => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
};

/** Et lite, realistisk, men helt syntetisk CRM: to moduler, migrasjoner, API-definisjon, tester, dokumentasjon og lisens. Rent (PASS) bortsett fra at den ene modulen mangler lisens. */
export function miniCrm() {
  return {
    "package.json": JSON.stringify({ name: "demo-crm", version: "1.0.0", license: "MIT", dependencies: { express: "^4.18.0", react: "^18.0.0" } }, null, 2),
    "package-lock.json": "{}\n",
    LICENSE: "MIT License\n\nPermission is hereby granted ...\n",
    "README.md": "# Demo CRM\n",
    "src/server.js": "const app = require('express')();\napp.get('/customers', (req, res) => res.json([]));\napp.post('/customers', (req, res) => res.status(201).end());\nmodule.exports = app;\n",
    "src/server.test.js": "test('ok', () => {});\n",
    "src/ui/App.jsx": "export const App = () => null;\n",
    "src/ui/style.css": "body { margin: 0; }\n",
    "db/migrations/001_init.sql": "CREATE TABLE customers (id int primary key, name text);\n\nCREATE TABLE IF NOT EXISTS public.orders (id int, customer_id int);\n",
    "db/migrations/002_extra.sql": "CREATE TABLE notes (id int);\n",
    "api/openapi.yaml": "openapi: 3.0.0\ninfo:\n  title: demo\n",
    "docs/guide.md": "# Guide\n",
    "assets/logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
    "legacy/old-importer.js": "module.exports = {};\n",
    "reports/pyproject.toml": '[project]\nname = "reports"\ndependencies = ["flask>=2", "sqlalchemy"]\nlicense = "Proprietary-Custom"\n',
    "reports/app.py": "from flask import Flask\napp = Flask(__name__)\n\n@app.route('/report')\ndef report():\n    return 'ok'\n"
  };
}

/** Bygger et inventar over en syntetisk mappe i prosessen (med den delte skanneren). */
export async function inventoryOf(src, limits = {}, fs) {
  const scanner = await getScanner();
  return buildInventory({ sourceReal: realpathSync(src), limits }, { scanner, fs });
}
/** Regner ut `content_hash` på nytt etter at et inventar er endret for hånd (kun for å lage GYLDIGE, men uvanlige inventarer i tester). */
export function reseal(inv) {
  const body = Object.fromEntries(Object.entries(inv).filter(([k]) => k !== "content_hash"));
  return { ...body, content_hash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}
export const deepCopy = (v) => JSON.parse(JSON.stringify(v));

// ---- kjøring
/** Kjører et verktøy som egen prosess. `nodeArgs` går foran skriptet (f.eks. --no-experimental-strip-types). */
export function runCli(script, args, { nodeArgs = [], cwd = tmpdir(), timeout = 120_000 } = {}) {
  const r = spawnSync(process.execPath, [...nodeArgs, script, ...args], { encoding: "utf8", cwd, timeout, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "C.UTF-8" } });
  return { status: r.status, signal: r.signal, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}
/** Fanger det en `main(argv, io)` skriver. */
export function captureIo() {
  const out = [];
  const err = [];
  return { io: { out: (s) => out.push(String(s)), err: (s) => err.push(String(s)) }, out: () => out.join(""), err: () => err.join("") };
}

// ---- tabeller i Markdown-rapporten
const BACKSLASH = String.fromCharCode(92);
/** Celler i én tabellrad (`| a | b |`): en omvendt skråstrek escaper tegnet etter seg, så `\|` er ikke en celleskiller. */
export function splitCells(line) {
  const cells = [];
  let cur = "";
  for (let i = 1; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === BACKSLASH) {
      cur += ch + (line[i + 1] ?? "");
      i += 1;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  return cells;
}
/** Alle tabeller i en Markdown-tekst: `{ header, separator, rows }` med cellene som lister. */
export function tablesOf(text) {
  const lines = text.split("\n");
  const tables = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith("|")) continue;
    const block = [];
    while (i < lines.length && lines[i].startsWith("|")) {
      block.push(lines[i]);
      i += 1;
    }
    tables.push({ header: splitCells(block[0]), separator: splitCells(block[1]), rows: block.slice(2).map(splitCells) });
  }
  return tables;
}
/** Tabellen hvis første overskriftscelle er `firstHeader` (eller undefined). */
export const tableWith = (text, firstHeader) => tablesOf(text).find((t) => t.header[0] === firstHeader);

// ---- øyeblikksbilder (kilden skal være uendret etter en kjøring)
/** Sortert liste av alle oppføringer under `root` med type og (for filer) størrelse og sha256 av innholdet. */
export function snapshot(root) {
  const rows = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) rows.push(`L ${r}`);
      else if (st.isDirectory()) {
        rows.push(`D ${r}`);
        walk(p, r);
      } else if (st.isFile()) rows.push(`F ${r} ${st.size} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`);
      else rows.push(`S ${r}`);
    }
  };
  walk(root, "");
  return rows.join("\n");
}
/** Alle filer (rekursivt) under en utdatamappe, med innhold som tekst. */
export function readAllText(root) {
  const out = [];
  if (!existsSync(root)) return out;
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push({ path: p, text: readFileSync(p, "utf8") });
    }
  };
  walk(root);
  return out;
}
