import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as empire from "../src/index.ts";
import {
  ROOT,
  findEmpireReferences,
  importSpecifiers,
  nameTokens,
  readRepoFiles,
  stripComments,
  type SourceFile
} from "./support/repo-scan.ts";

/** Kode uten kommentarer og uten innholdet i «...»/'...'-strenger: det kildevaktene mønstermatcher mot (en tekst som NEVNER `Date.now()` er ikke et kall). */
const codeOnly = (text: string): string => stripComments(text, { blankQuotedStrings: true });

/**
 * K7 (WP-MCE0, E17/E18, N01/N02/N06/N07): TRIPWIRES. Disse testene feiler hvis Empire-laget blir noe det aldri skal være. Hver vakt har en POSITIV KONTROLL (syntetiske filer som
 * SKAL felles), så en vakt som ikke lenger ser noe (ny katalogstruktur, ødelagt regex) ikke kan bli stille grønn.
 */

const SCANNED_DIRECTORIES = ["apps", "packages", "modules", "ops", "infra"] as const;
const SCANNED_ROOT_FILES = ["vitest.config.ts", "package.json", "tsconfig.base.json", "eslint.config.mjs"] as const;

/**
 * Filer UTENFOR `modules/empire` som får nevne pakken, med begrunnelse. Tom for annet enn testoppsettet: pakken er DORMANT (ingen importør i `apps/*`). MCE2/MCE3 legger til sine
 * importører HER, bevisst, i samme endring som kobler dem (og en forbudt importør kan aldri føres inn, se neste test).
 */
const ALLOWED_REFERENCES: Readonly<Record<string, string>> = {
  "vitest.config.ts": "alias @jarvis/empire for testkjøring (stioppslag, ingen import i produksjonskode)"
};

/** Pakker som ALDRI skal kunne bruke empire-laget: minne, kunnskap, ekspertise og kontekst (retrieval-flatene), og portvokterne (policy, tool-gateway, core, contracts). */
const FORBIDDEN_IMPORTER_PREFIXES = [
  "modules/memory/",
  "modules/knowledge/",
  "modules/expertise/",
  "modules/context/",
  "modules/tool-gateway/",
  "modules/policy/",
  "modules/core/",
  "packages/contracts/"
] as const;

const repoFiles: SourceFile[] = readRepoFiles(SCANNED_DIRECTORIES, SCANNED_ROOT_FILES);
const empireSources: SourceFile[] = readRepoFiles(["modules/empire/src"]);

describe("K7(a)/(d): importgrafen - ingen modul utenfor empire bruker pakken (cachen er aldri retrieval-/minne-/ekspertkilde)", () => {
  it("vakten ser repoet (ikke en tom skanning): mange filer, og alle forbudte importør-kataloger som finnes er med", () => {
    expect(repoFiles.length).toBeGreaterThan(500);
    for (const prefix of ["modules/memory/", "modules/knowledge/", "modules/context/", "modules/tool-gateway/", "modules/policy/", "modules/core/", "packages/contracts/"]) {
      expect(repoFiles.some((file) => file.path.startsWith(prefix)), prefix).toBe(true);
    }
    expect(repoFiles.some((file) => file.path === "vitest.config.ts")).toBe(true);
  });

  it("ingen fil utenfor modules/empire refererer til pakken, unntatt den navngitte listen (i dag kun testoppsettet)", () => {
    const offenders = findEmpireReferences(repoFiles).filter((path) => !(path in ALLOWED_REFERENCES));
    expect(offenders).toEqual([]);
    expect(findEmpireReferences(repoFiles).sort()).toEqual(Object.keys(ALLOWED_REFERENCES).sort());
  });

  it("minne, kunnskap, ekspertise, kontekst, tool-gateway, policy, core og contracts importerer aldri @jarvis/empire (hver for seg)", () => {
    for (const prefix of FORBIDDEN_IMPORTER_PREFIXES) {
      const refs = findEmpireReferences(repoFiles).filter((path) => path.startsWith(prefix));
      expect(refs, prefix).toEqual([]);
    }
  });

  it("den tillatte listen kan aldri inneholde en forbudt importør", () => {
    for (const allowed of Object.keys(ALLOWED_REFERENCES)) {
      for (const prefix of FORBIDDEN_IMPORTER_PREFIXES) expect(allowed.startsWith(prefix), `${allowed} mot ${prefix}`).toBe(false);
    }
  });

  it("ingen workspace-pakke har @jarvis/empire som avhengighet (heller ikke dev/peer/optional)", () => {
    const manifests = repoFiles.filter((file) => /(^|\/)package\.json$/.test(file.path) && file.path !== "modules/empire/package.json");
    expect(manifests.length).toBeGreaterThan(20);
    for (const manifest of manifests) {
      const parsed = JSON.parse(manifest.text) as Record<string, Record<string, string> | undefined>;
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        expect(Object.keys(parsed[field] ?? {}), `${manifest.path} ${field}`).not.toContain("@jarvis/empire");
      }
    }
  });

  describe("positive kontroller (vakten SER det den skal felle)", () => {
    const file = (path: string, text: string): SourceFile => ({ path, text });
    const flagged = (files: SourceFile[]): string[] => findEmpireReferences(files);

    it.each([
      ["statisk import", 'import { verifyEmpireGrant } from "@jarvis/empire";'],
      ["eksport fra", 'export * from "@jarvis/empire";'],
      ["dypimport", "import x from '@jarvis/empire/src/index.ts';"],
      ["dynamisk import", 'const m = await import("@jarvis/empire");'],
      ["require", 'const m = require("@jarvis/empire");'],
      ["relativ sti inn i pakken", 'import { x } from "../../empire/src/index.ts";'],
      ["relativ sti via modules", 'import { x } from "../../../modules/empire/src/index.ts";'],
      ["rotrelativ sti", 'const p = "modules/empire/src/index.ts";'],
      ["avhengighet i package.json", '{ "dependencies": { "@jarvis/empire": "workspace:*" } }']
    ])("felles: %s", (_label, text) => {
      expect(flagged([file("modules/memory/src/retriever.ts", text)])).toEqual(["modules/memory/src/retriever.ts"]);
    });

    it("felles også i apps, packages, ops og infra", () => {
      for (const path of ["apps/api/src/server.ts", "packages/contracts/src/x.ts", "ops/tools/run.mjs", "infra/local/service-env.mjs"]) {
        expect(flagged([file(path, 'import "@jarvis/empire";')]), path).toEqual([path]);
      }
    });

    it("felles ikke: filer INNE i modules/empire, og filer som ikke nevner pakken", () => {
      expect(flagged([file("modules/empire/src/x.ts", 'import "@jarvis/empire";')])).toEqual([]);
      expect(flagged([file("modules/memory/src/x.ts", 'import { z } from "zod"; const empireMetaphor = "empire of dirt";')])).toEqual([]);
      expect(flagged([file("modules/memory/src/x.ts", 'import { a } from "@jarvis/empirical";')])).toEqual([]);
    });
  });
});

describe("K7(c): strukturell vakt - ren pakke uten DB/fil/nettverk, uten nøkkelhåndtering og uten varig tilstand", () => {
  it("vakten ser pakkens kilde", () => {
    const names = empireSources.map((file) => file.path.replace("modules/empire/src/", "")).sort();
    for (const expected of ["aggregate-cache.ts", "epoch-book.ts", "epochs.ts", "grant.ts", "index.ts", "metrics.ts", "replay-guard.ts", "tier-change.ts", "tiers.ts", "verify-grant.ts"]) {
      expect(names).toContain(expected);
    }
  });

  it("importerer kun zod, @jarvis/contracts, node:crypto og egne filer (ingen DB-, fil-, nettverks- eller prosessmoduler)", () => {
    const allowed = new Set(["zod", "@jarvis/contracts", "node:crypto"]);
    for (const source of empireSources) {
      for (const spec of importSpecifiers(stripComments(source.text))) {
        if (spec.startsWith("./")) continue;
        expect(allowed.has(spec), `${source.path} importerer ${spec}`).toBe(true);
      }
    }
  });

  it("det eneste som hentes fra node:crypto er createHash (ingen nøkkelhåndtering, signering eller tilfeldighet)", () => {
    for (const source of empireSources) {
      for (const m of stripComments(source.text).matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:crypto"/g)) {
        const names = (m[1] as string).split(",").map((name) => name.trim()).filter(Boolean);
        expect(names, source.path).toEqual(["createHash"]);
      }
    }
  });

  const FORBIDDEN_CODE: ReadonlyArray<readonly [string, RegExp]> = [
    ["systemklokke", /\bDate\.now\s*\(/],
    ["systemklokke (new Date uten argument)", /\bnew\s+Date\s*\(\s*\)/],
    ["performance-klokke", /\bperformance\.now\s*\(/],
    ["tilfeldighet", /\b(Math\.random|randomUUID|randomBytes|randomInt|getRandomValues)\b/],
    ["miljø og prosess", /\bprocess\s*\.\s*(env|argv|cwd|exit|stdout|stderr)\b/],
    ["nettverk", /\b(fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(/],
    ["timere", /\b(setTimeout|setInterval|setImmediate|queueMicrotask)\s*\(/],
    ["dynamisk kode", /\b(eval|Function)\s*\(/],
    ["dynamisk import/require", /\b(require|import)\s*\(/],
    ["nøkkelhåndtering og kryptoprimitiver", /\b(createSign|createVerify|sign|verify|generateKeyPair(?:Sync)?|createPrivateKey|createPublicKey|createSecretKey|createHmac|createCipheriv|createDecipheriv|scrypt|pbkdf2)\s*\(/],
    ["fil og lagring", /\b(readFile|writeFile|appendFile|createReadStream|createWriteStream|localStorage|sessionStorage|indexedDB)\b/],
    ["modulnivå muterbar tilstand (let/var)", /^(?:export\s+)?(?:let|var)\s/m],
    ["modulnivå samling som kan samle data (Map/Set/tom liste/tomt objekt)", /^(?:export\s+)?const\s+\w+(?:\s*:[^=]+)?\s*=\s*(?:new\s+(?:Map|Set)\b|\[\s*\]|\{\s*\})/m],
    // Fiks-runde 1 (A-M2/B-L1): `as const` er kun typenivå. En eksportert liste/et eksportert objekt som ikke går gjennom Object.freeze/deepFreeze er delt, muterbar sikkerhetstilstand.
    ["eksportert array/objekt uten Object.freeze (delt, muterbar tilstand)", /^export\s+const\s+\w+(?:\s*:[^=]+)?\s*=\s*[[{]/m]
  ];

  it.each(FORBIDDEN_CODE.map((f) => [f[0], f[1]] as const))("pakkekoden bruker ikke: %s", (_label, pattern) => {
    for (const source of empireSources) {
      expect(pattern.test(codeOnly(source.text)), `${source.path} (${pattern})`).toBe(false);
    }
  });

  it("positive kontroller: mønstrene felle kode som BRUKER det forbudte, men ikke en kommentar som nevner det", () => {
    const bad: ReadonlyArray<readonly [string, string]> = [
      ["systemklokke", "const t = Date.now();"],
      ["systemklokke (new Date uten argument)", "const t = new Date();"],
      ["performance-klokke", "const t = performance.now();"],
      ["tilfeldighet", "const r = Math.random();"],
      ["tilfeldighet", "const id = randomUUID();"],
      ["miljø og prosess", "const k = process.env.KEY;"],
      ["nettverk", "await fetch(url);"],
      ["timere", "setTimeout(() => 1, 5);"],
      ["dynamisk kode", "eval(code);"],
      ["dynamisk import/require", 'const m = await import("x");'],
      ["nøkkelhåndtering og kryptoprimitiver", "const s = sign(null, bytes, key);"],
      ["nøkkelhåndtering og kryptoprimitiver", "const k = generateKeyPairSync('ed25519');"],
      ["fil og lagring", "await readFile(path);"],
      ["modulnivå muterbar tilstand (let/var)", "let counter = 0;"],
      ["modulnivå samling som kan samle data (Map/Set/tom liste/tomt objekt)", "const seen = new Map<string, string>();"],
      ["modulnivå samling som kan samle data (Map/Set/tom liste/tomt objekt)", "export const log = [];"],
      ["eksportert array/objekt uten Object.freeze (delt, muterbar tilstand)", 'export const NAMES = ["a", "b"] as const;'],
      ["eksportert array/objekt uten Object.freeze (delt, muterbar tilstand)", 'export const NAMES: readonly string[] = ["a", "b"];'],
      ["eksportert array/objekt uten Object.freeze (delt, muterbar tilstand)", 'export const MORE = [...NAMES, "c"] as const;'],
      ["eksportert array/objekt uten Object.freeze (delt, muterbar tilstand)", "export const TABLE = { a: 1 };"],
      ["eksportert array/objekt uten Object.freeze (delt, muterbar tilstand)", 'export const TABLE: Readonly<Record<string, number>> = {\n  a: 1\n};'],
      ["eksportert array/objekt uten Object.freeze (delt, muterbar tilstand)", 'export const SPLIT =\n  ["a", "b"] as const;']
    ];
    for (const [label, code] of bad) {
      const pattern = FORBIDDEN_CODE.find(([name]) => name === label)?.[1] as RegExp;
      expect(pattern.test(codeOnly(code)), `${label}: ${code}`).toBe(true);
    }
    const harmless = [
      "// Date.now() og Math.random() brukes aldri her\nconst x = 1;",
      "/* process.env.KEY */ const y = 2;",
      'const s = "Date.now()";',
      "const verified = verifyEmpireGrant(grant, ctx);",
      "const bytes = empireGrantSigningBytes(payload);",
      "const proofs = new WeakSet<object>();",
      "function f() { const local = new Map<string, number>(); return local; }",
      "const d = new Date(ms).toISOString();",
      "const p = Date.parse(value);",
      'export const FROZEN = Object.freeze(["a", "b"] as const);',
      'export const MORE_FROZEN = Object.freeze([...FROZEN, "c"] as const);',
      "export const TABLE_FROZEN: Readonly<Record<string, number>> = deepFreeze({ a: 1 });",
      "export const SCHEMA = z.object({ a: z.string() }).strict();",
      'const internalList = ["a", "b"] as const;'
    ];
    for (const code of harmless) {
      for (const [label, pattern] of FORBIDDEN_CODE) {
        expect(pattern.test(codeOnly(code)), `${label}: ${code}`).toBe(false);
      }
    }
  });

  it("stripComments beholder strenger og fjerner kun kommentarer; blankQuotedStrings tømmer «...»-/'...'-strenger men beholder malstrenger", () => {
    expect(stripComments('const a = "// ikke en kommentar"; // kommentar\nconst b = 1;')).toBe('const a = "// ikke en kommentar"; \nconst b = 1;');
    expect(stripComments("a /* blokk\nover linjer */ b")).toBe("a  b");
    expect(stripComments("const c = 'it\\'s /* fine */';")).toBe("const c = 'it\\'s /* fine */';");
    expect(stripComments("const d = `x // y`;")).toBe("const d = `x // y`;");
    expect(codeOnly('const e = "Date.now()"; const f = \'process.env\'; // x')).toBe('const e = ""; const f = \'\'; ');
    expect(codeOnly("const g = `${Date.now()}`;")).toBe("const g = `${Date.now()}`;");
    expect(codeOnly('const h = "a\\"b"; call();')).toBe('const h = ""; call();');
  });

  it("package.json: kun zod og @jarvis/contracts som kjøretidsavhengigheter, ingen DB-driver, og kun typecheck-skript", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, "modules/empire/package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies).sort()).toEqual(["@jarvis/contracts", "zod"]);
    expect(Object.keys(manifest.devDependencies).sort()).toEqual(["@jarvis/policy", "@jarvis/tool-gateway"]);
    expect(Object.keys(manifest.scripts)).toEqual(["typecheck"]);
  });

  describe("kontraktene har ingen credential-/secret-/token-felt", () => {
    const FORBIDDEN_FIELD = /(pass(word|wd)|secret|credential|token|api[_-]?key|private[_-]?key|access[_-]?key|secret[_-]?key|bearer|cookie|authorization|auth[_-]?header)/i;

    function collectKeys(schema: unknown, seen: Set<unknown> = new Set(), out: Set<string> = new Set()): Set<string> {
      if (typeof schema !== "object" || schema === null || seen.has(schema)) return out;
      seen.add(schema);
      const def = (schema as { _def?: Record<string, unknown> })._def;
      if (def === undefined) return out;
      switch (def["typeName"]) {
        case "ZodObject":
          for (const [key, value] of Object.entries((def["shape"] as () => Record<string, unknown>)())) {
            out.add(key);
            collectKeys(value, seen, out);
          }
          break;
        case "ZodArray":
          collectKeys(def["type"], seen, out);
          break;
        case "ZodOptional":
        case "ZodNullable":
        case "ZodDefault":
        case "ZodReadonly":
          collectKeys(def["innerType"], seen, out);
          break;
        case "ZodEffects":
          collectKeys(def["schema"], seen, out);
          break;
        case "ZodUnion":
        case "ZodDiscriminatedUnion":
          for (const option of def["options"] as unknown[]) collectKeys(option, seen, out);
          break;
        default:
          break;
      }
      return out;
    }

    const schemas = Object.entries(empire).filter(([, value]) => typeof value === "object" && value !== null && "_def" in value && "safeParse" in value);

    it("vakten ser kontraktene: alle de sentrale skjemaene er funnet, og de bærer de forventede feltene", () => {
      const names = schemas.map(([name]) => name);
      for (const expected of ["EmpireGrantSchema", "EmpireGrantPayloadSchema", "EpochEventSchema", "EpochReadingSchema", "EpochBookStateSchema", "CachedAggregateSchema", "KpiValueSchema", "MetricDefinitionSchema", "EntityStateSchema", "TierInputsSchema"]) {
        expect(names).toContain(expected);
      }
      const grantKeys = collectKeys(empire.EmpireGrantSchema);
      for (const key of ["jti", "user_id", "session_id", "device_key_id", "empire_id", "entities", "tier", "membership_epoch", "policy_epoch", "tier_epoch", "empire_epoch", "auth_strength", "issued_at", "expires_at", "entity_set_hash", "signature"]) {
        expect(grantKeys.has(key), key).toBe(true);
      }
    });

    it("ingen felt i noe eksportert skjema har et credential-/secret-/token-navn", () => {
      const all = new Set<string>();
      for (const [, schema] of schemas) collectKeys(schema, new Set(), all);
      expect(all.size).toBeGreaterThan(40);
      expect([...all].filter((key) => FORBIDDEN_FIELD.test(key))).toEqual([]);
    });

    it("positiv kontroll: et skjema med slike felt (også nøstet i liste/union/valgfritt) felles", () => {
      const nested = z.object({ ok: z.string(), inner: z.array(z.union([z.object({ api_key: z.string() }), z.object({ fine: z.number() })])).optional() });
      expect([...collectKeys(nested)].filter((key) => FORBIDDEN_FIELD.test(key))).toEqual(["api_key"]);
      for (const bad of ["password", "client_secret", "access_token", "refresh_token", "private_key", "Authorization", "bearer", "session_cookie", "credentials"]) {
        expect(FORBIDDEN_FIELD.test(bad), bad).toBe(true);
      }
      for (const fine of ["device_key_id", "signature", "auth_strength", "entity_set_hash", "jti"]) expect(FORBIDDEN_FIELD.test(fine), fine).toBe(false);
    });
  });

  describe("eksportflaten har ingen identitetstjeneste, innlogging, sesjons-/token-utstedelse, credential- eller hemmelighetsfunksjoner", () => {
    const FORBIDDEN_TOKENS = new Set(["login", "logout", "signin", "signup", "signout", "authenticate", "oauth", "mint", "vault", "credential", "credentials", "secret", "secrets", "password", "token", "tokens"]);
    const FORBIDDEN_PAIRS = [["issue", "grant"], ["issue", "session"], ["issue", "token"], ["create", "session"], ["create", "token"], ["create", "grant"], ["sign", "grant"]] as const;
    const forbidden = (name: string): boolean => {
      const tokens = nameTokens(name);
      if (tokens[0] === "sign") return true;
      if (tokens.some((token) => FORBIDDEN_TOKENS.has(token))) return true;
      return tokens.some((token, index) => FORBIDDEN_PAIRS.some(([first, second]) => token === first && tokens[index + 1] === second));
    };

    it("ingen eksportert funksjon/konstant har et slikt navn", () => {
      const names = Object.keys(empire);
      expect(names.length).toBeGreaterThan(100);
      expect(names.filter(forbidden)).toEqual([]);
    });

    it("positive kontroller: navn som ville vært en identitets-/credential-flate felles, og de ekte navnene i pakken (SigningBytes, verify, revalidate) gjør det ikke", () => {
      for (const bad of ["signEmpireGrant", "loginUser", "issueGrant", "createSession", "mintToken", "getCredential", "vaultRead", "refreshToken", "CLIENT_SECRET", "readPassword", "oauthCallback"]) {
        expect(forbidden(bad), bad).toBe(true);
      }
      for (const fine of ["empireGrantSigningBytes", "empirePossessionSigningBytes", "verifyEmpireGrant", "revalidateNavigationProof", "EMPIRE_GRANT_MAX_TTL_MS", "NAVIGATION_PROOF_EXCLUSIONS", "isVerifiedNavigationProof", "EpochBook"]) {
        expect(forbidden(fine), fine).toBe(false);
      }
      expect(nameTokens("empireGrantSigningBytes")).toEqual(["empire", "grant", "signing", "bytes"]);
      expect(nameTokens("EMPIRE_GRANT_MAX_TTL_MS")).toEqual(["empire", "grant", "max", "ttl", "ms"]);
      expect(nameTokens("ProcessLocalReplayGuard")).toEqual(["process", "local", "replay", "guard"]);
    });
  });
});

describe("K7: DORMANT - ingen migrasjon, ingen flagg, ingen tabell for Empire i denne leveransen", () => {
  it("ingen migrasjon nevner empire-tabeller eller tier-lagring", () => {
    const directory = join(ROOT, "modules/core/src/db/migrations");
    const files = readdirSync(directory).filter((name) => name.endsWith(".sql"));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter((name) => /\b(empires?|empire_[a-z_]+|entity_security_tiers?)\b/i.test(readFileSync(join(directory, name), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("ingen miljøflagg JARVIS_EMPIRE* i konfigurasjon, compose eller kode utenfor pakken (flagg kommer med MCE1/MCE2)", () => {
    const configFiles = readRepoFiles(["infra"], []);
    const flagged = [...repoFiles, ...configFiles].filter((file) => !file.path.startsWith("modules/empire/") && /JARVIS_EMPIRE/.test(file.text)).map((file) => file.path);
    expect(flagged).toEqual([]);
    expect(/JARVIS_EMPIRE/.test(readFileSync(join(ROOT, ".env.example"), "utf8"))).toBe(false);
  });
});
