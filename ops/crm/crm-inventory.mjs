#!/usr/bin/env node
// WP-JX4a (HF5 JX-4 del a, JX4-02): INVENTAR over en CRM-mappe (kildemappen). KUN LESING av kilden; utdata er én fil, `inventory.json`, i en utdatamappe utenfor kilden, repoet og alle git-arbeidstrær.
//   node ops/crm/crm-inventory.mjs --source <mappe> --out <mappe> [--max-depth N] [--max-files N] [--max-file-bytes N] [--max-total-bytes N]
// Ren node (ingen avhengigheter, ingen nettverk). Kilde og utdatamappe oppgis ALLTID eksplisitt (ingen standardkatalog, ingen miljøvariabel). Verktøyet flytter, endrer eller sletter aldri noe, og kjører ALDRI noe fra mappen (ingen import, install eller skript).
// Ubetrodd inndata: ingen sti, intet filnavn og intet filinnhold styrer noe utover å bli registrert. Symlenker følges aldri (de registreres; en lenke ut av roten er et funn), spesialfiler (FIFO, socket, enhet) åpnes aldri, kataloger for avhengigheter,
// byggutdata og versjonskontroll vandres ikke inn i (én rad hver), og hvert tak (dybde, antall oppføringer, filstørrelse, lest sum, funn, kandidater) gir en EKSPLISITT `truncated`-markering: aldri stille avkorting.
// Hemmeligheter: den FELLES skanneren (`modules/core/src/services/secret-scan.ts`) via dynamisk import; kan den ikke lastes, feiler verktøyet lukket. Kun sti, linjenummer og funntype registreres, aldri verdi eller utdrag, og sha256 for en fil med funn (eller et
// nøkkel-/credential-lignende navn), for en fil under 4096 byte (en hash av en liten fil med lav entropi kan gjettes ut) og for en datadump holdes tilbake. Alt som kommer fra kilden og havner i utdata redigeres av skanneren og får kontroll-/bidi-tegn skrevet som escape; hele utdatateksten skannes en gang til før den skrives.
// Alt er «kandidater»: verktøyet tolker ikke innholdet (kategorier, språk- og rammeverkstegn og kandidatlister er lukkede lister og mønstre). Samme kilde gir byte-lik `inventory.json` (sortert, ingen tidsstempler, ingen absolutte stier).
// Exit: 0 = skrevet og komplett, 3 = skrevet, men AVKORTET (se `truncated`), 2 = kan ikke kjøre eller nektet (ingenting skrevet).
import { Buffer, isUtf8 } from "node:buffer";
import { closeSync, constants as fsc, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { TextDecoder } from "node:util";
import {
  CATEGORIES,
  CONTENT_CLASSES,
  DEFAULT_LIMITS,
  FILE_FLAGS,
  FRAMEWORKS,
  HARD_LIMITS,
  INVENTORY_FILE,
  INVENTORY_TOOL,
  LANGUAGES,
  LICENCE_STATUSES,
  NOT_ANALYSED,
  PRUNE_KINDS,
  SCHEMA_VERSION,
  SPECIAL_KINDS,
  SYMLINK_CLASSES,
  ToolError,
  TRUNCATION_REASONS,
  UNREADABLE_KINDS,
  assertNoSecrets,
  canonicalJson,
  decodeName,
  defaultIo,
  ensureOutputDir,
  errCode,
  escapeBytes,
  escapeName,
  isEntrypoint,
  isSafeDisplayPath,
  isSafeModuleId,
  isSafeText,
  loadSharedScanner,
  makeSafeText,
  parseFlags,
  parseLimit,
  planOutput,
  planSource,
  replanOutput,
  requireScanner,
  sha256Hex,
  writeNewFile
} from "./crm-common.mjs";

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lukkede tabeller (alt under er data: navn og endelser, ingen tolkning av innhold)

const setOf = (s) => new Set(s.split(/\s+/).filter((x) => x.length > 0));

/** Språktegn fra filendelse (lukket liste `LANGUAGES`). */
const EXT_LANGUAGE = new Map(
  Object.entries({
    javascript: "js mjs cjs jsx",
    typescript: "ts mts cts tsx",
    python: "py",
    ruby: "rb",
    php: "php",
    java: "java",
    kotlin: "kt kts",
    go: "go",
    rust: "rs",
    csharp: "cs",
    swift: "swift",
    c_cpp: "c h cc cpp cxx hpp",
    shell: "sh bash zsh",
    sql: "sql"
  }).flatMap(([lang, exts]) => exts.split(" ").map((e) => [e, lang]))
);
const SOURCE_EXTS = setOf("js mjs cjs ts mts cts py rb php java kt kts go rs cs swift c h cc cpp cxx hpp sh bash zsh ps1 pl pm lua r dart ex exs clj groovy gradle vb fs fsx scala m mm bat cmd erl hs coffee");
const UI_EXTS = setOf("html htm xhtml css scss sass less vue svelte jsx tsx ejs hbs handlebars pug njk twig erb svg astro");
const CONFIG_EXTS = setOf("json yaml yml toml ini cfg conf properties xml plist");
const DOC_EXTS = setOf("md mdx rst adoc txt org");
const DATA_TEXT_EXTS = setOf("csv tsv ndjson jsonl ldif vcf ics");
const BINARY_DATA_EXTS = setOf("sqlite sqlite3 db mdb accdb parquet avro xls xlsx ods dump bak");
const MIGRATION_DIRS = setOf("migrations migration migrate alembic flyway liquibase evolutions");
const MIGRATION_EXTS = setOf("sql js ts mjs cjs py rb php cs java kt xml yaml yml json");
const TEST_DIRS = setOf("test tests __tests__ spec specs __mocks__ e2e cypress");
const API_EXTS = setOf("proto graphql gql wsdl raml");
const CONFIG_NAMES = setOf("dockerfile makefile procfile jenkinsfile vagrantfile .gitignore .gitattributes .dockerignore .editorconfig .nvmrc .prettierrc .eslintrc .babelrc .npmignore .browserslistrc");
const TEXT_EXTS = new Set([...SOURCE_EXTS, ...UI_EXTS, ...CONFIG_EXTS, ...DOC_EXTS, ...DATA_TEXT_EXTS, "sql", "env", "pem", "key", "lock"]);

/** Navn som tilsier en hemmelighetsfil (kun på NAVNET: innholdet tas aldri med). */
const SECRET_EXACT = setOf(".env .envrc .npmrc .pypirc .netrc .htpasswd .git-credentials .dockercfg .pgpass id_rsa id_dsa id_ecdsa id_ed25519 credentials kubeconfig secrets secret");
const SECRET_EXT = setOf("pem key p12 pfx jks keystore kdbx ppk gpg pgp p8 pkcs12 keytab env");
const SECRET_DIRS = setOf(".ssh .aws .gnupg .kube .docker secrets .secrets credentials");
/** Navneord (etter oppdeling på tegnsetting og små/store bokstaver) som tilsier en hemmelighetsfil, men kun når endelsen ikke er en kildekodeendelse (`token.service.ts` er kode, ikke en nøkkel). */
const SECRET_TOKENS = setOf("secret secrets credential credentials password passwords passwd token tokens apikey privatekey secretkey accesskey keystore truststore htpasswd");
const SECRET_PAIRS = [["api", "key"], ["private", "key"], ["secret", "key"], ["access", "key"], ["auth", "token"], ["service", "account"]];
const SECRET_NAME_EXTS = setOf("json yml yaml toml ini cfg conf config properties txt xml plist secret secrets");
const ENV_TEMPLATE_SUFFIXES = setOf("example sample template dist defaults");

/** Kataloger som ikke vandres inn i (navnet sammenlignes med små bokstaver). */
const DEPENDENCY_CACHE_DIRS = setOf("node_modules bower_components jspm_packages .venv venv site-packages __pypackages__ .pnpm-store .yarn .npm vendor pods .m2 .gradle .cargo .nuget .tox");
const BUILD_OUTPUT_DIRS = setOf("dist build out target .next .nuxt .svelte-kit .output .turbo .parcel-cache .angular .cache coverage __pycache__ .pytest_cache .mypy_cache .nyc_output storybook-static .docusaurus .vercel .serverless .eggs obj");
const VCS_DIRS = setOf(".git .svn .hg .bzr");
const BUILD_FILE_EXTS = setOf("pyc pyo class o obj so dll dylib exe a lib jar war ear whl egg map node");

/** Avhengighetsmanifester og låsefiler (navn med små bokstaver). */
const MANIFEST_NAMES = setOf("package.json requirements.txt pyproject.toml pipfile setup.py setup.cfg gemfile composer.json pom.xml build.gradle build.gradle.kts go.mod cargo.toml mix.exs pubspec.yaml package.swift podfile packages.config");
const MANIFEST_EXTS = setOf("csproj fsproj vbproj");
const LOCK_NAMES = setOf("package-lock.json yarn.lock pnpm-lock.yaml npm-shrinkwrap.json poetry.lock pipfile.lock gemfile.lock composer.lock cargo.lock go.sum mix.lock pubspec.lock podfile.lock packages.lock.json gradle.lockfile bun.lockb");

/** Rammeverkstegn: lukkede lister over avhengighetsnavn. JSON-manifester (package.json, composer.json) sammenlignes på EKSAKTE nøkler; tekstmanifester (requirements.txt, Gemfile, pom.xml, *.csproj ...) på hele navn med ordgrenser (`flask-cors` er ikke `flask`). */
const JSON_SIGNS = {
  express: ["express"], fastify: ["fastify"], koa: ["koa"], nestjs: ["@nestjs/core"], nextjs: ["next"], nuxt: ["nuxt"], react: ["react"], vue: ["vue"], angular: ["@angular/core"], svelte: ["svelte"],
  prisma: ["prisma", "@prisma/client"], typeorm: ["typeorm"], sequelize: ["sequelize"], knex: ["knex"], mongoose: ["mongoose"], graphql: ["graphql"],
  laravel: ["laravel/framework"], symfony: ["symfony/framework-bundle", "symfony/symfony"]
};
const TEXT_SIGNS = {
  django: ["django"], flask: ["flask"], fastapi: ["fastapi"], sqlalchemy: ["sqlalchemy"], rails: ["rails"], sinatra: ["sinatra"],
  spring_boot: ["org.springframework.boot"], dotnet_aspnet: ["Microsoft.NET.Sdk.Web", "Microsoft.AspNetCore.App"]
};
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, (c) => `${String.fromCharCode(92)}${c}`);
const toSignMap = (signs) => new Map(Object.entries(signs).flatMap(([id, names]) => names.map((n) => [n.toLowerCase(), id])));
const JSON_SIGN_TO_FRAMEWORK = toSignMap(JSON_SIGNS);
const TEXT_SIGN_TO_FRAMEWORK = toSignMap(TEXT_SIGNS);
const TEXT_SIGN_RE = new RegExp(`(?<![A-Za-z0-9_.@/-])(${[...TEXT_SIGN_TO_FRAMEWORK.keys()].map(escapeRe).join("|")})(?![A-Za-z0-9_.-])`, "gi");
const JSON_DEP_SECTIONS = { "package.json": ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"], "composer.json": ["require", "require-dev"] };

/** Kjente lisens-id-er (liten SPDX-liste). Alt annet i et license-felt er «ukjent» (UNLICENSED, uttrykk, fritekst): verktøyet tolker ikke lisenser. */
const KNOWN_LICENCE_IDS = setOf("MIT Apache-2.0 BSD-2-Clause BSD-3-Clause ISC MPL-2.0 0BSD Unlicense CC0-1.0 GPL-2.0 GPL-3.0 LGPL-2.1 LGPL-3.0 AGPL-3.0 GPL-2.0-only GPL-2.0-or-later GPL-3.0-only GPL-3.0-or-later LGPL-2.1-only LGPL-2.1-or-later LGPL-3.0-only LGPL-3.0-or-later AGPL-3.0-only AGPL-3.0-or-later");
/** Kopivenstre-familien (GPL, LGPL og AGPL) blant de kjente id-ene, avledet fra listen over slik at de to ikke kommer ut av takt. Kun en heuristikk på selve id-en (importgaten advarer med `copyleft_declared`): verktøyet vurderer ikke lisensvilkår. */
export const COPYLEFT_LICENCE_IDS = Object.freeze([...KNOWN_LICENCE_IDS].filter((id) => /^(?:AGPL|LGPL|GPL)-/.test(id)).sort());
/** Filer under denne størrelsen (og datadumper, uansett størrelse) får ALDRI per-fil-hash: en sha256 av en liten fil med lav entropi (et nummer, en e-postadresse, et navn) kan gjettes ut og er da klartekst-ekvivalent. */
const SHA256_MIN_BYTES = 4096;
const LICENCE_FILE_RE = /^(licen[cs]e|copying|copyright|notice|unlicense|patents)([._-].*)?$/i;
const RETIRED_RE = /(^|[._-])(old|legacy|deprecated|backup|bak|archive|archived|unused|obsolete|tmp|temp|copy|orig)([._-]|$)/i;

/** Tillatte binærfiler: filendelsen OG de magiske bytene må stemme. Alt annet binært er «ukjent binærfil» (importgaten). */
const bytesAt = (buf, off, bytes) => buf.length >= off + bytes.length && bytes.every((b, i) => buf[off + i] === b);
const asciiAt = (buf, off, s) => bytesAt(buf, off, [...s].map((c) => c.charCodeAt(0)));
const ALLOWED_BINARIES = [
  { id: "png", exts: ["png"], match: (b) => bytesAt(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { id: "jpeg", exts: ["jpg", "jpeg"], match: (b) => bytesAt(b, 0, [0xff, 0xd8, 0xff]) },
  { id: "gif", exts: ["gif"], match: (b) => asciiAt(b, 0, "GIF87a") || asciiAt(b, 0, "GIF89a") },
  { id: "webp", exts: ["webp"], match: (b) => asciiAt(b, 0, "RIFF") && asciiAt(b, 8, "WEBP") },
  { id: "ico", exts: ["ico"], match: (b) => bytesAt(b, 0, [0, 0, 1, 0]) },
  { id: "pdf", exts: ["pdf"], match: (b) => asciiAt(b, 0, "%PDF-") },
  { id: "woff", exts: ["woff"], match: (b) => asciiAt(b, 0, "wOFF") },
  { id: "woff2", exts: ["woff2"], match: (b) => asciiAt(b, 0, "wOF2") },
  { id: "ttf", exts: ["ttf"], match: (b) => bytesAt(b, 0, [0, 1, 0, 0]) || asciiAt(b, 0, "true") },
  { id: "otf", exts: ["otf"], match: (b) => asciiAt(b, 0, "OTTO") }
];
const ALLOWED_BY_EXT = new Map(ALLOWED_BINARIES.flatMap((a) => a.exts.map((e) => [e, a])));
/** Kjente binære signaturer som gjør en fil binær selv uten null-byte (kjente, ikke tillatte typer). */
const STRONG_MAGIC = [
  (b) => bytesAt(b, 0, [0x89, 0x50, 0x4e, 0x47]),
  (b) => bytesAt(b, 0, [0xff, 0xd8, 0xff]),
  (b) => bytesAt(b, 0, [0x1f, 0x8b]),
  (b) => bytesAt(b, 0, [0x50, 0x4b, 0x03, 0x04]) || bytesAt(b, 0, [0x50, 0x4b, 0x05, 0x06]),
  (b) => bytesAt(b, 0, [0x7f, 0x45, 0x4c, 0x46]),
  (b) => bytesAt(b, 0, [0xfe, 0xed, 0xfa]) || bytesAt(b, 0, [0xce, 0xfa, 0xed, 0xfe]) || bytesAt(b, 0, [0xcf, 0xfa, 0xed, 0xfe]),
  (b) => bytesAt(b, 0, [0xca, 0xfe, 0xba, 0xbe]),
  (b) => bytesAt(b, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
  (b) => bytesAt(b, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]),
  (b) => asciiAt(b, 0, "SQLite format 3"),
  (b) => asciiAt(b, 0, "%PDF-"),
  (b) => asciiAt(b, 0, "GIF8"),
  (b) => asciiAt(b, 0, "Rar!"),
  (b) => asciiAt(b, 0, "RIFF") && asciiAt(b, 8, "WEBP"),
  (b) => asciiAt(b, 0, "wOFF") || asciiAt(b, 0, "wOF2")
];
const hasStrongMagic = (buf) => STRONG_MAGIC.some((f) => f(buf));

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Klassifisering (rene funksjoner; navn og endelser, ingen tolkning)

/** Filendelsen (liten bokstav) uten punktum: «» for filer uten endelse og for punktfiler som `.env`. */
export function extOf(baseLower) {
  const i = baseLower.lastIndexOf(".");
  return i > 0 ? baseLower.slice(i + 1) : "";
}

const tokensOf = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 0);

function isSecretCandidate(rawName, base, ext, dirs) {
  if (SECRET_EXACT.has(base) || SECRET_EXT.has(ext)) return true;
  if (base.startsWith(".env.") && !ENV_TEMPLATE_SUFFIXES.has(base.slice(5))) return true;
  if (dirs.some((d) => SECRET_DIRS.has(d))) return true;
  if (!SECRET_NAME_EXTS.has(ext) && ext !== "") return false;
  const tokens = tokensOf(rawName);
  if (tokens.some((t) => SECRET_TOKENS.has(t))) return true;
  const singular = tokens.map((t) => (t.endsWith("s") ? t.slice(0, -1) : t));
  return singular.some((t, i) => SECRET_PAIRS.some(([a, b]) => t === a && singular[i + 1] === b));
}

/** Kategori for en fil ut fra NAVN/STI (`segs` = rå leddnavn, siste ledd er filnavnet), størrelse og innholdsklasse. Rekkefølgen er rangeringen: hemmelighetsnavn og byggutdata slår alt, deretter lisens, binær, test, migrasjon, API, data, UI, konfig, dokument, kilde. */
export function classifyEntry({ segs, size = 0, content = "text" }) {
  const raw = segs[segs.length - 1] ?? "";
  const lower = segs.map((s) => s.toLowerCase());
  const base = lower[lower.length - 1] ?? "";
  const dirs = lower.slice(0, -1);
  const ext = extOf(base);
  if (isSecretCandidate(raw, base, ext, dirs)) return "secret_candidate";
  if (BUILD_FILE_EXTS.has(ext) || /\.(min|bundle|chunk)\.(js|css)$/.test(base)) return "build_output";
  if ((LICENCE_FILE_RE.test(base) && (ext === "" || DOC_EXTS.has(ext) || ext === "html" || ext === "htm")) || dirs.some((d) => d === "licenses" || d === "licences")) return "licence";
  if (content.startsWith("binary_") || ALLOWED_BY_EXT.has(ext)) return BINARY_DATA_EXTS.has(ext) ? "data_dump" : "binary";
  if (dirs.some((d) => TEST_DIRS.has(d)) || /^(test_.*|.*[._-](test|tests|spec))\.[a-z0-9]+$/.test(base)) return "test";
  if ((dirs.some((d) => MIGRATION_DIRS.has(d)) && MIGRATION_EXTS.has(ext)) || (ext === "sql" && (/\.(up|down)\.sql$/.test(base) || /^v\d+(_\d+)*__/.test(base) || /^\d{3,}[_-]/.test(base)))) return "migration";
  if (API_EXTS.has(ext) || /^(openapi|swagger|asyncapi)([._-].*)?\.(json|ya?ml)$/.test(base) || base.endsWith(".postman_collection.json")) return "api_definition";
  if (BINARY_DATA_EXTS.has(ext) || DATA_TEXT_EXTS.has(ext) || ext === "sql") return "data_dump";
  if ((ext === "json" || ext === "xml" || ext === "yaml" || ext === "yml") && size > 1024 * 1024) return "data_dump";
  if (UI_EXTS.has(ext)) return "ui";
  if (CONFIG_EXTS.has(ext) || CONFIG_NAMES.has(base) || (base.startsWith(".env.") && ENV_TEMPLATE_SUFFIXES.has(base.slice(5))) || MANIFEST_NAMES.has(base) || LOCK_NAMES.has(base) || MANIFEST_EXTS.has(ext)) return "config";
  if (DOC_EXTS.has(ext) || /^(readme|changelog|contributing|authors|codeowners)([._-].*)?$/.test(base)) return "doc";
  if (SOURCE_EXTS.has(ext)) return "source";
  return "unknown";
}

/** Navn på en katalog som ikke vandres inn i: `dependency_cache`, `build_output` eller `vcs_metadata` (ellers null). */
export function pruneKindOf(nameLower) {
  if (VCS_DIRS.has(nameLower)) return "vcs_metadata";
  if (DEPENDENCY_CACHE_DIRS.has(nameLower)) return "dependency_cache";
  if (BUILD_OUTPUT_DIRS.has(nameLower) || nameLower.endsWith(".egg-info")) return "build_output";
  return null;
}

const controlHeavy = (units) => {
  let n = 0;
  for (const u of units) if ((u >= 1 && u <= 8) || (u >= 0x0e && u <= 0x1a) || (u >= 0x1c && u <= 0x1f)) n += 1;
  return n > 8 && n * 100 > units.length;
};

const UTF8 = new TextDecoder("utf-8", { fatal: false });
const UTF16LE_STRICT = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true });
function decodeUtf16(buf, little) {
  const body = buf.subarray(2);
  if (body.length % 2 !== 0) return null;
  const bytes = little ? body : Buffer.from(body).swap16();
  let text;
  try {
    text = UTF16LE_STRICT.decode(bytes);
  } catch {
    return null;
  }
  if (text.includes(String.fromCharCode(0))) return null;
  const units = [];
  for (let i = 0; i < text.length; i += 1) units.push(text.charCodeAt(i));
  return controlHeavy(units) ? null : text;
}

/**
 * Innholdsklasse (se `CONTENT_CLASSES`). En endelse på listen over tillatte binærfiler krever riktige magiske bytes (ellers `binary_mismatch`, også for TEKST under en binær endelse). Ellers er en fil binær ved en kjent
 * signatur, en null-byte eller mange kontrolltegn (UTF-16 med BOM er tekst når den dekodes plausibelt): binær under en tekstendelse er `binary_disguised`, ellers `binary_unknown`.
 */
export function classifyContent(buf, ext) {
  const out = { content: "text", text: null, utf16: false, invalidUtf8: false, empty: buf.length === 0 };
  const allowed = ALLOWED_BY_EXT.get(ext);
  if (allowed !== undefined) {
    out.content = allowed.match(buf) ? "binary_allowed" : "binary_mismatch";
    return out;
  }
  const binaryName = TEXT_EXTS.has(ext) ? "binary_disguised" : "binary_unknown";
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    const text = decodeUtf16(buf, buf[0] === 0xff);
    if (text === null) {
      out.content = binaryName;
      return out;
    }
    out.text = text;
    out.utf16 = true;
    return out;
  }
  if (hasStrongMagic(buf) || buf.includes(0) || controlHeavy(buf)) {
    out.content = binaryName;
    return out;
  }
  out.invalidUtf8 = !isUtf8(buf);
  out.text = UTF8.decode(buf);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Innholdsfunn (mønstre som TELLES eller navngis som kandidater; ingen tolkning)

const KIND_RE = /^[a-z][a-z0-9_]{0,39}$/;
/**
 * Linjenumre (1-basert: 1 + antall linjeskift FØR forskyvet) for stigende forskyv i en tekst. Lineær: pekeren `nl` er det neste ikke-telte linjeskiftet og flyttes kun fremover, så hele teksten skannes høyst én gang uansett antall treff
 * (før ble det neste linjeskiftet søkt opp på nytt for HVERT treff, og én lang linje med mange treff ga kvadratisk tid).
 */
export function linesAt(text, offsets) {
  const out = [];
  let line = 1;
  let nl = text.indexOf("\n");
  for (const off of offsets) {
    while (nl !== -1 && nl < off) {
      line += 1;
      nl = text.indexOf("\n", nl + 1);
    }
    out.push(line);
  }
  return out;
}

const TABLE_RE = /\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(;,]{1,128})/gi;
const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_$]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_$]{0,63}){0,2}$/;
const ROUTE_PATTERNS = [
  /\b(?:app|router|server|api|routes|fastify)\.(?:get|post|put|patch|delete|all|route)\s*\(\s*[`'"]\//g,
  /@(?:Get|Post|Put|Patch|Delete|Controller|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping)\s*\(/g,
  /@\w{1,40}\.(?:route|get|post|put|patch|delete)\s*\(/g,
  /\b(?:re_)?path\s*\(\s*r?['"]/g,
  /^[ \t]*(?:get|post|put|patch|delete|resources|resource|namespace|root)[ \t]+['":]/gm,
  /\bRoute::(?:get|post|put|patch|delete|any|resource|apiResource)\s*\(/g
];
const ROUTE_COUNT_CAP = 1_000_000;

/** Antall rutemønstre i en tekst. Treff som overlapper (`@app.route(` treffer to mønstre) telles én gang. Kun et TALL: stien, metoden og parametrene tolkes ikke. */
function countRoutes(text) {
  const spans = [];
  for (const base of ROUTE_PATTERNS) {
    const re = new RegExp(base.source, base.flags);
    for (let m = re.exec(text); m !== null && spans.length < ROUTE_COUNT_CAP; m = re.exec(text)) spans.push([m.index, m.index + m[0].length]);
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let n = 0;
  let end = -1;
  for (const [s, e] of spans) {
    if (s < end) continue;
    n += 1;
    end = e;
  }
  return n;
}

/** CREATE TABLE-kandidater (kun navnet og linjen). De første `cap` beholdes; resten telles (`dropped`) uten å lagres. */
function tableCandidates(text, cap) {
  const found = [];
  const offsets = [];
  let dropped = 0;
  const re = new RegExp(TABLE_RE.source, TABLE_RE.flags);
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const name = (m[1] ?? "").replace(/[`"[\]]/g, "");
    if (!TABLE_NAME_RE.test(name)) continue;
    if (found.length < cap) {
      found.push(name);
      offsets.push(m.index);
    } else dropped += 1;
  }
  const lines = linesAt(text, offsets);
  return { items: found.map((name, i) => ({ name, line: lines[i] ?? 1 })), dropped };
}

function frameworksOfText(text) {
  const out = new Set();
  const re = new RegExp(TEXT_SIGN_RE.source, TEXT_SIGN_RE.flags);
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const id = TEXT_SIGN_TO_FRAMEWORK.get((m[1] ?? "").toLowerCase());
    if (id !== undefined) out.add(id);
  }
  return out;
}

/** Fra et manifest: rammeverkstegn og license-felt slik de står (rå strenger; kalleren redigerer og escaper dem). JSON-manifester leses som JSON, de øvrige med mønstre. Ulesbar JSON gir ingen data. */
function readManifest(baseLower, text) {
  const frameworks = new Set();
  const licences = [];
  if (baseLower === "package.json" || baseLower === "composer.json") {
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { frameworks, licences };
    }
    if (json === null || typeof json !== "object" || Array.isArray(json)) return { frameworks, licences };
    for (const section of JSON_DEP_SECTIONS[baseLower]) {
      const deps = Object.hasOwn(json, section) ? json[section] : undefined;
      if (deps === null || typeof deps !== "object" || Array.isArray(deps)) continue;
      for (const key of Object.keys(deps)) {
        const id = JSON_SIGN_TO_FRAMEWORK.get(key.toLowerCase());
        if (id !== undefined) frameworks.add(id);
      }
    }
    const lic = Object.hasOwn(json, "license") ? json.license : undefined;
    const legacy = Object.hasOwn(json, "licenses") ? json.licenses : undefined;
    const take = (v) => {
      if (typeof v === "string") licences.push(v);
      else if (v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.type === "string") licences.push(v.type);
    };
    if (Array.isArray(lic)) lic.forEach(take);
    else take(lic);
    if (Array.isArray(legacy)) legacy.forEach(take);
    return { frameworks, licences };
  }
  for (const id of frameworksOfText(text)) frameworks.add(id);
  if (baseLower === "pyproject.toml" || baseLower === "cargo.toml") {
    for (const m of text.matchAll(/^[ \t]*license[ \t]*=[ \t]*["']([^"'\n]{1,100})["']/gm)) licences.push(m[1] ?? "");
    for (const m of text.matchAll(/^[ \t]*license[ \t]*=[ \t]*\{[ \t]*(?:text|file)[ \t]*=[ \t]*["']([^"'\n]{1,100})["']/gm)) licences.push(m[1] ?? "");
  } else if (baseLower === "pom.xml") {
    for (const m of text.matchAll(/<license>\s*<name>([^<]{1,100})<\/name>/g)) licences.push(m[1] ?? "");
  }
  return { frameworks, licences };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Inventaret

/** Slår sammen angitte tak med standardene og validerer dem (heltall 1..hard grense). */
export function resolveLimits(partial = {}) {
  const out = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (!Object.hasOwn(partial, key) || partial[key] === undefined) continue;
    const v = partial[key];
    if (!Number.isSafeInteger(v) || v < 1 || v > HARD_LIMITS[key]) throw new ToolError("usage", `taket ${key} må være et heltall mellom 1 og ${HARD_LIMITS[key]}`);
    out[key] = v;
  }
  return out;
}

const SLASH = Buffer.from("/");
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const lastIndexSlash = (p) => p.lastIndexOf("/");
const dirOfPath = (p) => (lastIndexSlash(p) === -1 ? "." : p.slice(0, lastIndexSlash(p)));

/**
 * Bygger inventaret. `opts.sourceReal` er kildemappens VIRKELIGE sti (validert av `planSource`). `deps.scanner` er den felles skanneren (påkrevd: uten den feiler funksjonen lukket); `deps.fs` kan overstyre filsystemkall (kun tester).
 * Kilden leses kun (lstat, readdir, open med O_NOFOLLOW og O_NONBLOCK, fstat, read, realpath for symlenker); ingenting skrives.
 */
export function buildInventory(opts, deps = {}) {
  const scanner = requireScanner(deps.scanner);
  const fsx = { lstatSync, readdirSync, openSync, fstatSync, readSync, closeSync, realpathSync, ...(deps.fs ?? {}) };
  const limits = resolveLimits(opts?.limits ?? {});
  const sourceReal = opts?.sourceReal;
  if (typeof sourceReal !== "string" || sourceReal.length === 0) throw new ToolError("usage", "sourceReal må oppgis");
  const rootBuf = Buffer.from(sourceReal);
  const safe = makeSafeText(scanner, 100);

  const st = { entries: 0, bytesRead: 0, stopped: false, files: [], symlinks: [], pruned: [], special: [], unreadable: [], findings: [], truncation: new Map(), candidateCount: 0 };
  const cut = (reason, n = 1) => st.truncation.set(reason, (st.truncation.get(reason) ?? 0) + n);

  const kindsOf = (text) => [...new Set(scanner.scanForSecrets(text).findings.map((f) => (KIND_RE.test(f.kind) ? f.kind : "unknown_type")))].sort();

  /** Ett leddnavn: rå tekst (til klassifisering), visning (escapet og redigert) og funntyper i selve navnet. */
  function makeSeg(nameBuf) {
    const { text, valid } = decodeName(nameBuf);
    const scanned = scanner.scanForSecrets(text);
    const kinds = scanned.findings.length > 0 ? kindsOf(text) : [];
    let display;
    if (kinds.length > 0) display = escapeName(scanned.text);
    else display = valid ? escapeName(text) : escapeBytes(nameBuf);
    return { raw: text, display, valid, kinds };
  }
  /** Visningsstien til en oppføring (leddene limt sammen) og funntypene i NAVNET. Finner skanneren noe i den SAMMENLIMTE stien (et mønster over en skråstrek), redigeres hele stien og typene regnes som navnefunn. */
  function entryOf(segs) {
    const last = segs[segs.length - 1];
    const joined = segs.map((s) => s.display).join("/");
    const scanned = scanner.scanForSecrets(joined);
    if (scanned.findings.length === 0) return { path: joined, kinds: last.kinds, last };
    return { path: scanned.text, kinds: [...new Set([...last.kinds, ...kindsOf(joined)])].sort(), last };
  }

  function addFinding(path, line, kind) {
    if (st.findings.length >= limits.maxFindings) {
      cut("findings_cap");
      return;
    }
    st.findings.push({ path, line, kind });
  }
  const nameFindings = (ep) => {
    for (const kind of ep.kinds) addFinding(ep.path, 0, kind);
  };

  function classifySymlink(childBuf) {
    try {
      const target = fsx.realpathSync(childBuf, { encoding: "buffer" });
      const prefix = Buffer.concat([rootBuf, SLASH]);
      const inside = target.equals(rootBuf) || (target.length > prefix.length && target.subarray(0, prefix.length).equals(prefix));
      return inside ? "inside_root" : "outside_root";
    } catch {
      return "unresolved";
    }
  }

  function readLimited(childBuf) {
    let fd;
    try {
      fd = fsx.openSync(childBuf, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
    } catch (e) {
      return { ok: false, reason: "error", error: errCode(e) };
    }
    try {
      const fst = fsx.fstatSync(fd);
      if (!fst.isFile()) return { ok: false, reason: "not_regular" };
      const size = fst.size;
      if (size > limits.maxFileBytes) return { ok: false, reason: "oversize", size };
      if (st.bytesRead + size > limits.maxTotalBytes) return { ok: false, reason: "total_cap", size };
      const buf = Buffer.allocUnsafe(size);
      let off = 0;
      while (off < size) {
        const n = fsx.readSync(fd, buf, off, size - off, null);
        if (n === 0) break;
        off += n;
      }
      st.bytesRead += off;
      return { ok: true, buf: off === size ? buf : buf.subarray(0, off) };
    } catch (e) {
      return { ok: false, reason: "error", error: errCode(e) };
    } finally {
      try {
        fsx.closeSync(fd);
      } catch {
        /* en feil ved lukking endrer ikke det som ble lest */
      }
    }
  }

  const extras = new Map();

  function recordFile(segs, ep, lst, childBuf) {
    const path = ep.path;
    const last = ep.last;
    const rawSegs = segs.map((s) => s.raw);
    const baseLower = last.raw.toLowerCase();
    const ext = extOf(baseLower);
    const flags = new Set();
    if (!last.valid) flags.add("name_invalid_utf8");
    if (ep.kinds.length > 0) flags.add("name_redacted");
    if (segs.some((s) => s.valid && s.display !== s.raw && s.kinds.length === 0)) flags.add("name_escaped");
    nameFindings(ep);

    const rd = readLimited(childBuf);
    if (!rd.ok && rd.reason === "not_regular") {
      st.special.push({ path, kind: "unknown" });
      return;
    }
    let size = lst.size;
    let content = "unread";
    let sha256 = null;
    let text = null;
    let category;
    const extra = { ext, baseLower, tables: [], routes: 0, frameworks: [], licences: [] };
    if (rd.ok) {
      size = rd.buf.length;
      const cc = classifyContent(rd.buf, ext);
      content = cc.content;
      text = cc.text;
      if (cc.empty) flags.add("empty");
      if (cc.utf16) flags.add("utf16_text");
      if (cc.invalidUtf8) flags.add("invalid_utf8");
      category = classifyEntry({ segs: rawSegs, size, content });
      let hasFindings = false;
      if (text !== null) {
        const spans = scanner.scanSecretSpans(text).sort((a, b) => a.start - b.start);
        if (spans.length > 0) {
          const lines = linesAt(text, spans.map((s) => s.start));
          const seen = new Set();
          spans.forEach((s, i) => {
            const kind = KIND_RE.test(s.kind) ? s.kind : "unknown_type";
            const key = `${lines[i]}:${kind}`;
            if (seen.has(key)) return;
            seen.add(key);
            hasFindings = true;
            addFinding(path, lines[i] ?? 1, kind);
          });
        }
        if (ext === "sql") {
          const room = Math.max(0, limits.maxCandidates - st.candidateCount);
          const tables = tableCandidates(text, room);
          if (tables.dropped > 0) cut("candidates_cap", tables.dropped);
          extra.tables = tables.items;
          st.candidateCount += extra.tables.length;
        }
        if (category === "source") extra.routes = countRoutes(text);
        if (MANIFEST_NAMES.has(baseLower) || /\.(csproj|fsproj|vbproj)$/.test(baseLower)) {
          const m = readManifest(baseLower, text);
          extra.frameworks = [...m.frameworks];
          extra.licences = m.licences.map((v) => safe(v));
        }
      }
      if (hasFindings || ep.kinds.length > 0 || category === "secret_candidate" || category === "data_dump" || size < SHA256_MIN_BYTES) flags.add("sha256_withheld");
      else sha256 = sha256Hex(rd.buf);
    } else {
      category = classifyEntry({ segs: rawSegs, size, content: "unread" });
      if (rd.reason === "oversize") {
        flags.add("oversize_not_read");
        cut("file_size_cap");
      } else if (rd.reason === "total_cap") {
        flags.add("total_cap_not_read");
        cut("total_bytes_cap");
      } else {
        flags.add("read_error");
        st.unreadable.push({ path, kind: "file", error: rd.error });
      }
      if (category === "secret_candidate") flags.add("sha256_withheld");
    }
    const file = { path, size, sha256, category, content, module: "", flags: [...flags].sort() };
    st.files.push(file);
    extras.set(file, extra);
  }

  function visitDir(dirBuf, segs, depth) {
    let names;
    try {
      names = fsx.readdirSync(dirBuf, { encoding: "buffer" });
    } catch (e) {
      st.unreadable.push({ path: segs.length === 0 ? "." : entryOf(segs).path, kind: "directory", error: errCode(e) });
      return;
    }
    names.sort(Buffer.compare);
    for (let i = 0; i < names.length; i += 1) {
      if (st.stopped) return;
      const nameBuf = names[i];
      st.entries += 1;
      if (st.entries > limits.maxFiles) {
        st.stopped = true;
        cut("file_count_cap", names.length - i);
        return;
      }
      const childBuf = Buffer.concat([dirBuf, SLASH, nameBuf]);
      const seg = makeSeg(nameBuf);
      const childSegs = [...segs, seg];
      const ep = entryOf(childSegs);
      const path = ep.path;
      let lst;
      try {
        lst = fsx.lstatSync(childBuf);
      } catch (e) {
        nameFindings(ep);
        st.unreadable.push({ path, kind: "file", error: errCode(e) });
        continue;
      }
      if (lst.isSymbolicLink()) {
        nameFindings(ep);
        st.symlinks.push({ path, class: classifySymlink(childBuf), module: "" });
      } else if (lst.isDirectory()) {
        nameFindings(ep);
        const prune = pruneKindOf(seg.raw.toLowerCase());
        if (prune !== null) st.pruned.push({ path, kind: prune, module: "" });
        else if (depth + 1 > limits.maxDepth) cut("depth_cap");
        else visitDir(childBuf, childSegs, depth + 1);
      } else if (lst.isFile()) {
        if (VCS_DIRS.has(seg.raw.toLowerCase())) {
          nameFindings(ep);
          st.pruned.push({ path, kind: "vcs_metadata", module: "" });
        } else recordFile(childSegs, ep, lst, childBuf);
      } else {
        nameFindings(ep);
        const kind = lst.isFIFO() ? "fifo" : lst.isSocket() ? "socket" : lst.isBlockDevice() ? "block_device" : lst.isCharacterDevice() ? "char_device" : "unknown";
        st.special.push({ path, kind });
      }
    }
  }

  visitDir(rootBuf, [], 0);

  // ---- moduler: nærmeste overliggende katalog med et avhengighetsmanifest, ellers toppmappen (eller «.» for filer i roten)
  const manifestDirs = new Set();
  for (const f of st.files) {
    const x = extras.get(f);
    if (MANIFEST_NAMES.has(x.baseLower) || MANIFEST_EXTS.has(x.ext)) manifestDirs.add(dirOfPath(f.path));
  }
  const moduleOf = (path) => {
    const parts = path.split("/");
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const dir = i === 0 ? "." : parts.slice(0, i).join("/");
      if (manifestDirs.has(dir)) return dir;
    }
    return parts.length > 1 ? (parts[0] ?? ".") : ".";
  };
  for (const list of [st.files, st.symlinks, st.pruned]) for (const e of list) e.module = moduleOf(e.path);

  const mods = new Map();
  const modOf = (id) => {
    let m = mods.get(id);
    if (m === undefined) {
      m = { id, files: 0, bytes: 0, languages: new Map(), frameworks: new Set(), manifests: new Map(), lockfiles: new Map(), licenceFiles: [], licenceFields: [], tables: [], apiFiles: [], routes: 0, retired: new Set() };
      mods.set(id, m);
    }
    return m;
  };
  for (const f of st.files.slice().sort(byPath)) {
    const x = extras.get(f);
    const m = modOf(f.module);
    m.files += 1;
    m.bytes += f.size;
    const lang = EXT_LANGUAGE.get(x.ext);
    if (lang !== undefined && f.content !== "binary_allowed") m.languages.set(lang, (m.languages.get(lang) ?? 0) + 1);
    if (MANIFEST_NAMES.has(x.baseLower) || MANIFEST_EXTS.has(x.ext)) {
      const key = MANIFEST_EXTS.has(x.ext) ? `*.${x.ext}` : x.baseLower;
      m.manifests.set(key, (m.manifests.get(key) ?? 0) + 1);
      for (const fw of x.frameworks) m.frameworks.add(fw);
      for (const v of x.licences) m.licenceFields.push({ manifest: f.path, value: v });
    }
    if (LOCK_NAMES.has(x.baseLower)) m.lockfiles.set(x.baseLower, (m.lockfiles.get(x.baseLower) ?? 0) + 1);
    if (f.category === "licence") m.licenceFiles.push(f.path);
    if (f.category === "api_definition") m.apiFiles.push(f.path);
    for (const t of x.tables) m.tables.push({ name: safe(t.name), path: f.path, line: t.line });
    m.routes += x.routes;
    const parts = f.path.split("/");
    for (let i = 0; i < parts.length; i += 1) {
      if (RETIRED_RE.test(parts[i] ?? "") || (parts[i] ?? "").endsWith("~")) {
        m.retired.add(parts.slice(0, i + 1).join("/"));
        break;
      }
    }
  }
  for (const list of [st.symlinks, st.pruned]) for (const e of list) modOf(e.module);
  if (mods.size === 0) modOf(".");

  const licenceStatusOf = (m) => {
    const values = m.licenceFields.map((f) => f.value.trim());
    if (values.length > 0) return values.every((v) => KNOWN_LICENCE_IDS.has(v)) ? "declared_known" : "declared_unknown";
    return m.licenceFiles.length > 0 ? "file_only" : "missing";
  };
  const counts = (map) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, count]) => ({ name, count }));
  const modules = [...mods.values()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((m) => ({
      id: m.id,
      files: m.files,
      bytes: m.bytes,
      languages: Object.fromEntries(LANGUAGES.filter((l) => m.languages.has(l)).map((l) => [l, m.languages.get(l)])),
      frameworks: FRAMEWORKS.filter((f) => m.frameworks.has(f)),
      manifests: counts(m.manifests),
      lockfiles: counts(m.lockfiles),
      licence_files: m.licenceFiles.slice().sort(),
      licence_fields: m.licenceFields.slice().sort((a, b) => byPath({ path: a.manifest + a.value }, { path: b.manifest + b.value })),
      licence_status: licenceStatusOf(m),
      table_candidates: m.tables.slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)),
      api_definition_files: m.apiFiles.slice().sort(),
      route_pattern_count: m.routes,
      possibly_retired: [...m.retired].sort().slice(0, 200)
    }));

  const files = st.files.slice().sort(byPath);
  const categories = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  let bytes = 0;
  let unscanned = 0;
  for (const f of files) {
    categories[f.category] += 1;
    bytes += f.size;
    if (f.content === "unread") unscanned += 1;
  }
  const findings = st.findings.slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line !== b.line ? a.line - b.line : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  const truncation = TRUNCATION_REASONS.filter((r) => st.truncation.has(r)).map((reason) => ({ reason, count: st.truncation.get(reason) }));
  const body = {
    schema_version: SCHEMA_VERSION,
    tool: INVENTORY_TOOL,
    source_id: sha256Hex(sourceReal),
    limits: { max_depth: limits.maxDepth, max_files: limits.maxFiles, max_file_bytes: limits.maxFileBytes, max_total_bytes: limits.maxTotalBytes, max_candidates: limits.maxCandidates, max_findings: limits.maxFindings },
    truncated: truncation.length > 0,
    truncation,
    totals: { files: files.length, bytes, bytes_read: st.bytesRead, symlinks: st.symlinks.length, pruned_dirs: st.pruned.length, special_files: st.special.length, unreadable: st.unreadable.length, unscanned, findings: findings.length },
    categories,
    files,
    symlinks: st.symlinks.slice().sort(byPath),
    pruned_dirs: st.pruned.slice().sort(byPath),
    special_files: st.special.slice().sort(byPath),
    unreadable: st.unreadable.slice().sort(byPath),
    secret_findings: findings,
    modules,
    not_analysed: [...NOT_ANALYSED]
  };
  return { ...body, content_hash: `sha256:${sha256Hex(canonicalJson(body))}` };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Validering (importgate og rapport leser inventaret på nytt: filen er ubetrodd inndata som alt annet)

export class InventoryError extends ToolError {
  /** @param {string} message */
  constructor(message) {
    super("inventory_invalid", message, 2);
    this.name = "InventoryError";
  }
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const isHex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const inSet = (list, v) => typeof v === "string" && list.includes(v);

function exact(obj, keys, where) {
  if (!isObj(obj)) throw new InventoryError(`${where}: forventet et objekt`);
  const have = Object.keys(obj);
  if (have.length !== keys.length || !keys.every((k) => Object.hasOwn(obj, k))) throw new InventoryError(`${where}: feil sett av felt`);
}
function list(v, where) {
  if (!Array.isArray(v)) throw new InventoryError(`${where}: forventet en liste`);
  return v;
}

/** Streng validering av et inventar (lukkede nøkkelsett, lukkede verdilister, tellerne mot listene, trygge stier og innholdshashen). Kaster `InventoryError` (kun feltstier i meldingen, aldri verdier). Gir samme objekt tilbake når det er gyldig. */
export function validateInventory(inv) {
  exact(inv, ["schema_version", "tool", "source_id", "limits", "truncated", "truncation", "totals", "categories", "files", "symlinks", "pruned_dirs", "special_files", "unreadable", "secret_findings", "modules", "not_analysed", "content_hash"], "inventar");
  if (inv.schema_version !== SCHEMA_VERSION) throw new InventoryError("schema_version: ukjent versjon");
  if (inv.tool !== INVENTORY_TOOL) throw new InventoryError("tool: ikke et inventar fra dette verktøyet");
  if (!isHex64(inv.source_id)) throw new InventoryError("source_id: ugyldig");
  exact(inv.limits, ["max_depth", "max_files", "max_file_bytes", "max_total_bytes", "max_candidates", "max_findings"], "limits");
  for (const k of Object.keys(inv.limits)) if (!isInt(inv.limits[k], 1)) throw new InventoryError(`limits.${k}: ugyldig`);
  if (typeof inv.truncated !== "boolean") throw new InventoryError("truncated: forventet sann/usann");
  const truncation = list(inv.truncation, "truncation");
  truncation.forEach((t, i) => {
    exact(t, ["reason", "count"], `truncation[${i}]`);
    if (!inSet(TRUNCATION_REASONS, t.reason) || !isInt(t.count, 1)) throw new InventoryError(`truncation[${i}]: ugyldig`);
  });
  if (new Set(truncation.map((t) => t.reason)).size !== truncation.length) throw new InventoryError("truncation: dublett årsak");
  if (inv.truncated !== (truncation.length > 0)) throw new InventoryError("truncated: stemmer ikke med truncation");
  exact(inv.totals, ["files", "bytes", "bytes_read", "symlinks", "pruned_dirs", "special_files", "unreadable", "unscanned", "findings"], "totals");
  for (const k of Object.keys(inv.totals)) if (!isInt(inv.totals[k])) throw new InventoryError(`totals.${k}: ugyldig`);
  exact(inv.categories, CATEGORIES, "categories");

  const files = list(inv.files, "files");
  const symlinks = list(inv.symlinks, "symlinks");
  const pruned = list(inv.pruned_dirs, "pruned_dirs");
  const special = list(inv.special_files, "special_files");
  const unreadable = list(inv.unreadable, "unreadable");
  const findings = list(inv.secret_findings, "secret_findings");
  const modules = list(inv.modules, "modules");
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  let bytes = 0;
  let unread = 0;
  const moduleIds = new Set();
  modules.forEach((m, i) => {
    if (isObj(m) && isSafeModuleId(m.id)) moduleIds.add(m.id);
    else throw new InventoryError(`modules[${i}].id: ugyldig`);
  });
  if (moduleIds.size !== modules.length) throw new InventoryError("modules: dublett modul-id");
  const paths = new Set();
  files.forEach((f, i) => {
    const where = `files[${i}]`;
    exact(f, ["path", "size", "sha256", "category", "content", "module", "flags"], where);
    if (!isSafeDisplayPath(f.path)) throw new InventoryError(`${where}.path: ugyldig sti`);
    if (!isInt(f.size)) throw new InventoryError(`${where}.size: ugyldig`);
    if (!inSet(CATEGORIES, f.category)) throw new InventoryError(`${where}.category: utenfor listen`);
    if (!inSet(CONTENT_CLASSES, f.content)) throw new InventoryError(`${where}.content: utenfor listen`);
    if (!moduleIds.has(f.module)) throw new InventoryError(`${where}.module: ukjent modul`);
    const flags = list(f.flags, `${where}.flags`);
    if (!flags.every((x) => inSet(FILE_FLAGS, x)) || new Set(flags).size !== flags.length) throw new InventoryError(`${where}.flags: utenfor listen`);
    if (f.sha256 !== null && !isHex64(f.sha256)) throw new InventoryError(`${where}.sha256: ugyldig`);
    if ((f.sha256 === null) !== (f.content === "unread" || flags.includes("sha256_withheld"))) throw new InventoryError(`${where}.sha256: stemmer ikke med innholdsklasse og flagg`);
    if (f.sha256 !== null && (f.size < SHA256_MIN_BYTES || f.category === "data_dump")) throw new InventoryError(`${where}.sha256: skal holdes tilbake for små filer og datadumper`);
    counts[f.category] += 1;
    bytes += f.size;
    if (f.content === "unread") unread += 1;
    paths.add(f.path);
  });
  for (const c of CATEGORIES) if (inv.categories[c] !== counts[c]) throw new InventoryError(`categories.${c}: stemmer ikke med files`);
  const withModule = (arr, where, keys, check) =>
    arr.forEach((e, i) => {
      exact(e, keys, `${where}[${i}]`);
      // En ulesbar rotkatalog står som «.»; ellers er alle stier trygge visningsstier.
      if (!(where === "unreadable" ? isSafeModuleId(e.path) : isSafeDisplayPath(e.path))) throw new InventoryError(`${where}[${i}].path: ugyldig sti`);
      if (e.module !== undefined && !moduleIds.has(e.module)) throw new InventoryError(`${where}[${i}].module: ukjent modul`);
      if (!check(e)) throw new InventoryError(`${where}[${i}]: ugyldig`);
    });
  withModule(symlinks, "symlinks", ["path", "class", "module"], (e) => inSet(SYMLINK_CLASSES, e.class));
  withModule(pruned, "pruned_dirs", ["path", "kind", "module"], (e) => inSet(PRUNE_KINDS, e.kind));
  withModule(special, "special_files", ["path", "kind"], (e) => inSet(SPECIAL_KINDS, e.kind));
  withModule(unreadable, "unreadable", ["path", "kind", "error"], (e) => inSet(UNREADABLE_KINDS, e.kind) && (e.error === "UNKNOWN" || (typeof e.error === "string" && /^E[A-Z0-9_]{1,24}$/.test(e.error))));
  withModule(findings, "secret_findings", ["path", "line", "kind"], (e) => isInt(e.line) && typeof e.kind === "string" && (KIND_RE.test(e.kind) || e.kind === "unknown_type") && (paths.has(e.path) || e.line === 0));
  modules.forEach((m, i) => {
    const where = `modules[${i}]`;
    exact(m, ["id", "files", "bytes", "languages", "frameworks", "manifests", "lockfiles", "licence_files", "licence_fields", "licence_status", "table_candidates", "api_definition_files", "route_pattern_count", "possibly_retired"], where);
    if (!isInt(m.files) || !isInt(m.bytes) || !isInt(m.route_pattern_count)) throw new InventoryError(`${where}: ugyldig teller`);
    if (!inSet(LICENCE_STATUSES, m.licence_status)) throw new InventoryError(`${where}.licence_status: utenfor listen`);
    if (!isObj(m.languages) || !Object.keys(m.languages).every((k) => LANGUAGES.includes(k) && isInt(m.languages[k], 1))) throw new InventoryError(`${where}.languages: ugyldig`);
    if (!Array.isArray(m.frameworks) || !m.frameworks.every((f) => inSet(FRAMEWORKS, f))) throw new InventoryError(`${where}.frameworks: utenfor listen`);
    for (const key of ["manifests", "lockfiles"]) {
      const arr = list(m[key], `${where}.${key}`);
      arr.forEach((c, j) => {
        exact(c, ["name", "count"], `${where}.${key}[${j}]`);
        if (!isSafeText(c.name, 100) || !isInt(c.count, 1)) throw new InventoryError(`${where}.${key}[${j}]: ugyldig`);
      });
    }
    for (const key of ["licence_files", "api_definition_files", "possibly_retired"]) if (!list(m[key], `${where}.${key}`).every(isSafeDisplayPath)) throw new InventoryError(`${where}.${key}: ugyldig sti`);
    list(m.licence_fields, `${where}.licence_fields`).forEach((f, j) => {
      exact(f, ["manifest", "value"], `${where}.licence_fields[${j}]`);
      if (!isSafeDisplayPath(f.manifest) || !isSafeText(f.value, 400)) throw new InventoryError(`${where}.licence_fields[${j}]: ugyldig`);
    });
    list(m.table_candidates, `${where}.table_candidates`).forEach((t, j) => {
      exact(t, ["name", "path", "line"], `${where}.table_candidates[${j}]`);
      if (!isSafeText(t.name, 400) || !isSafeDisplayPath(t.path) || !isInt(t.line, 1)) throw new InventoryError(`${where}.table_candidates[${j}]: ugyldig`);
    });
  });
  if (modules.reduce((n, m) => n + m.files, 0) !== files.length) throw new InventoryError("modules: filtellingen stemmer ikke med files");
  const t = inv.totals;
  if (t.files !== files.length || t.symlinks !== symlinks.length || t.pruned_dirs !== pruned.length || t.special_files !== special.length || t.unreadable !== unreadable.length || t.findings !== findings.length || t.bytes !== bytes || t.unscanned !== unread) throw new InventoryError("totals: stemmer ikke med listene");
  const na = list(inv.not_analysed, "not_analysed");
  if (!na.every((c) => inSet(NOT_ANALYSED, c)) || new Set(na).size !== na.length) throw new InventoryError("not_analysed: utenfor listen");
  const { content_hash: stated, ...body } = inv;
  if (typeof stated !== "string" || stated !== `sha256:${sha256Hex(canonicalJson(body))}`) throw new InventoryError("content_hash: stemmer ikke med innholdet (inventaret er endret etter at det ble laget)");
  return inv;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kommandolinje

export const USAGE = `bruk: node ops/crm/crm-inventory.mjs --source <mappe> --out <mappe> [--max-depth N] [--max-files N] [--max-file-bytes N] [--max-total-bytes N]
  --source  CRM-mappen (utenfor repoet; leses kun)
  --out     utdatamappen for inventory.json (utenfor kilden, repoet og alle git-arbeidstrær; opprettes; en eksisterende inventory.json overskrives aldri)
Exit: 0 skrevet og komplett, 3 skrevet men avkortet, 2 kan ikke kjøre eller nektet (ingenting skrevet).
`;
const SPEC = { values: { "--source": "once", "--out": "once", "--max-depth": "once", "--max-files": "once", "--max-file-bytes": "once", "--max-total-bytes": "once" }, bools: ["--help"] };

/** Kommandoen. `deps` er kun for tester (skanner, repo-rot, filsystem). Aldri et unntak ut: hver feil blir en lukket melding og en exit-kode. */
export async function main(argv, io = defaultIo(), deps = {}) {
  try {
    const flags = parseFlags(argv, SPEC);
    if (flags.has("--help")) {
      io.out(USAGE);
      return 0;
    }
    const source = flags.get("--source");
    const out = flags.get("--out");
    if (source === undefined || out === undefined) throw new ToolError("usage", "--source og --out må oppgis begge (ingen standardkatalog)");
    const limits = {};
    for (const [flag, key] of [["--max-depth", "maxDepth"], ["--max-files", "maxFiles"], ["--max-file-bytes", "maxFileBytes"], ["--max-total-bytes", "maxTotalBytes"]]) {
      if (flags.has(flag)) limits[key] = parseLimit(flag, flags.get(flag), HARD_LIMITS[key]);
    }
    const scanner = requireScanner(deps.scanner !== undefined ? deps.scanner : await loadSharedScanner());
    const sourceReal = planSource(source, deps.repoRoot);
    const outCtx = { sourceReal, repoRoot: deps.repoRoot };
    const outDir = planOutput(out, outCtx);
    const inventory = buildInventory({ sourceReal, limits }, { scanner, fs: deps.fs });
    // et inventar som verktøyets egen validator avviser (for eksempel en visningssti over 4096 tegn etter escaping) skrives aldri: gaten og rapporten ville avvist det
    try {
      validateInventory(inventory);
    } catch (e) {
      if (e instanceof InventoryError) throw new ToolError("inventory_self_invalid", `inventaret avvises av verktøyets egen validator (${e.message}): ingenting er skrevet`);
      throw e;
    }
    const text = canonicalJson(inventory);
    assertNoSecrets(scanner, text, "inventaret");
    replanOutput(out, outCtx, outDir);
    ensureOutputDir(outDir);
    writeNewFile(outDir, INVENTORY_FILE, text);
    const t = inventory.totals;
    io.out(`Inventar skrevet: ${INVENTORY_FILE}\n`);
    io.out(`Filer: ${t.files} (${t.bytes} byte), moduler: ${inventory.modules.length}, symlenker: ${t.symlinks}, kataloger ikke vandret inn i: ${t.pruned_dirs}, spesialfiler: ${t.special_files}, ulesbare: ${t.unreadable}, hemmelighetsfunn: ${t.findings}\n`);
    io.out(`Avkortet: ${inventory.truncated ? `JA (${inventory.truncation.map((x) => `${x.reason}:${x.count}`).join(", ")})` : "nei"}\n`);
    io.out(`Innholdshash: ${inventory.content_hash}\n`);
    return inventory.truncated ? 3 : 0;
  } catch (e) {
    if (e instanceof ToolError) {
      io.err(`${e.message}\n`);
      return e.exitCode;
    }
    io.err(`uventet feil (${e !== null && typeof e === "object" && typeof e.name === "string" ? e.name.slice(0, 40) : "ukjent"})\n`);
    return 2;
  }
}

if (isEntrypoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
