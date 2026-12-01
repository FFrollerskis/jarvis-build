import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { PKG, callsTo, exportedNames, identifiersOf, importsOf, isRelative, memberAccesses, newExpressions, rel, srcFiles, stringLiterals } from "./ast-helpers.ts";

/**
 * K10 (a, c, e): tripwires som tar pakken i aa bryte planens anti-dupliseringskonstitusjon (D-EX-01) eller prosjektets adapterregler. ECHTE importgraf-/AST-sjekker (aldri regex over rakilde),
 * saa en kommentar eller en streng gir aldri falsk treff og en import ikke kan skjules bak formatering.
 */
const ALLOWED_EXTERNAL: ReadonlySet<string> = new Set(["zod", "@jarvis/contracts", "@jarvis/self-modification", "node:crypto"]);
const files = srcFiles();
const allImports = files.flatMap((f) => importsOf(f));

/** Kjente leverandor-SDK-er/-klienter (CLAUDE.md regel 3: ingen modul importerer leverandor-SDK direkte). */
const VENDOR_SDK = [
  /^openai(\/|$)/, /^@openai\//, /^@anthropic-ai\//, /^anthropic(\/|$)/, /^@google\/(genai|generative-ai)/, /^@google-cloud\//, /^google-auth-library/, /^googleapis(\/|$)/, /^@aws-sdk\//, /^aws-sdk/,
  /^@azure\//, /^ollama(\/|$)/, /^cohere-ai/, /^@mistralai\//, /^mistralai/, /^langchain(\/|$)/, /^@langchain\//, /^llamaindex/, /^@llamaindex\//, /^ai(\/|$)/, /^@ai-sdk\//, /^groq-sdk/,
  /^replicate(\/|$)/, /^together-ai/, /^@huggingface\//, /^@pinecone-database\//, /^@supabase\//, /^supabase(\/|$)/, /^firebase/, /^stripe(\/|$)/, /^@stripe\//, /^twilio(\/|$)/, /^@slack\//,
  /^@notionhq\//, /^@octokit\//, /^octokit(\/|$)/, /^pg(\/|$)/, /^embedded-postgres/, /^@temporalio\//, /^bullmq/, /^inngest/
];

/** Pakker en ren ekspertise-pakke aldri skal importere direkte (skrivende policy-/runtime-API, DB, orkestrering). */
const FORBIDDEN_JARVIS = [
  "@jarvis/policy", "@jarvis/tool-gateway", "@jarvis/core", "@jarvis/owner-controls", "@jarvis/executive", "@jarvis/tasks", "@jarvis/model-gateway", "@jarvis/provider-adapters",
  "@jarvis/memory", "@jarvis/knowledge", "@jarvis/business", "@jarvis/watchdog", "@jarvis/erasure", "@jarvis/conversation-graph"
];

const PARALLEL_OWNER = /swarm|eval-?lab|freshness-?monitor|monitor-?loop|research-?orchestrator|policy-?gateway|authority-?plane|tenan(?:cy|t)-?(?:service|store|resolver)|identity-?(?:service|provider)|credential-?(?:store|pool|vault)|acl-?(?:service|store|table)|scheduler|cron|daemon/i;

describe("K10(a): ingen leverandor-SDK og kun godkjente avhengigheter", () => {
  it("fant kildefiler og importer aa sjekke (vakten er ikke tom)", () => {
    expect(files.length).toBeGreaterThanOrEqual(15);
    expect(allImports.length).toBeGreaterThan(40);
  });

  it("hver import i src/ er relativ eller paa den lukkede listen (zod, contracts, self-modification, node:crypto)", () => {
    const outside = allImports.filter((i) => !isRelative(i.specifier) && !ALLOWED_EXTERNAL.has(i.specifier)).map((i) => `${rel(i.file)} -> ${i.specifier}`);
    expect(outside).toEqual([]);
  });

  it("ingen import er et kjent leverandor-SDK (eksplisitt liste, uavhengig av den lukkede listen over)", () => {
    const sdk = allImports.filter((i) => VENDOR_SDK.some((re) => re.test(i.specifier))).map((i) => `${rel(i.file)} -> ${i.specifier}`);
    expect(sdk).toEqual([]);
    // Positiv kontroll: moenstrene treffer faktisk det de skal.
    for (const name of ["openai", "@anthropic-ai/sdk", "@google/genai", "pg", "@aws-sdk/client-s3", "ai", "stripe"]) expect(VENDOR_SDK.some((re) => re.test(name)), name).toBe(true);
    for (const name of ["zod", "@jarvis/contracts", "node:crypto", "./x.ts"]) expect(VENDOR_SDK.some((re) => re.test(name)), name).toBe(false);
  });

  it("dynamiske import()/require() finnes ikke (ingen skjult lasting)", () => {
    expect(allImports.filter((i) => i.kind === "dynamic" || i.kind === "require").map((i) => rel(i.file))).toEqual([]);
  });

  it("alle eksterne avhengigheter koden bruker staar i `dependencies` (D-423), og `dependencies` har ingenting ekstra", () => {
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { dependencies: Record<string, string>; devDependencies?: Record<string, string>; scripts: Record<string, string> };
    const used = new Set(allImports.map((i) => i.specifier).filter((s) => !isRelative(s) && !s.startsWith("node:")));
    expect([...used].sort()).toEqual(Object.keys(pkg.dependencies).sort());
    expect(Object.keys(pkg.scripts)).toEqual(["typecheck"]);
    expect(pkg.devDependencies).toBeUndefined();
  });
});

describe("K10(a/c): de to eneste utenforimportene er smale og navngitte", () => {
  it("@jarvis/self-modification importeres KUN fra injection-port.ts, og kun ingestRadarItem + sanitizeUntrustedText", () => {
    const sm = allImports.filter((i) => i.specifier === "@jarvis/self-modification");
    expect(sm.map((i) => basename(i.file))).toEqual(["injection-port.ts"]);
    expect(sm[0]!.kind).toBe("import");
    expect([...sm[0]!.names].sort()).toEqual(["ingestRadarItem", "sanitizeUntrustedText"]);
  });

  it("node:crypto importeres kun for createHash (ingen tilfeldighet, ingen noekler) og kun fra canonical.ts og injection-port.ts", () => {
    const crypto = allImports.filter((i) => i.specifier === "node:crypto");
    expect(crypto.map((i) => basename(i.file)).sort()).toEqual(["canonical.ts", "injection-port.ts"]);
    for (const i of crypto) expect(i.names, rel(i.file)).toEqual(["createHash"]);
  });

  it("@jarvis/contracts importeres kun for rene typer/skjema/hjelpere (canonicalStringify, JsonValue, CapabilityClass, DataSensitivitySchema)", () => {
    const contracts = allImports.filter((i) => i.specifier === "@jarvis/contracts");
    expect(contracts.length).toBeGreaterThan(0);
    const names = new Set(contracts.flatMap((i) => i.names));
    expect([...names].sort()).toEqual(["CapabilityClass", "DataSensitivitySchema", "JsonValue", "canonicalStringify"]);
  });
});

describe("K10(c): pakken importerer ikke skrivende policy-/runtime-API", () => {
  it("ingen import av policy, tool-gateway, core, owner-controls, executive, tasks, model-gateway, minne/kunnskap, DB", () => {
    const bad = allImports.filter((i) => FORBIDDEN_JARVIS.includes(i.specifier) || i.specifier.startsWith("@jarvis/") && !["@jarvis/contracts", "@jarvis/self-modification"].includes(i.specifier));
    expect(bad.map((i) => `${rel(i.file)} -> ${i.specifier}`)).toEqual([]);
  });

  it("ingen kodeidentifikator ser ut som en skrivende policy-/tilgangs-/audit-operasjon", () => {
    const WRITE_OP = /^(?:set|update|write|insert|delete|grant|revoke|approve|sign|issue|mint|rotate|persist|save|publish|execute|invoke|dispatch)(?:Policy|Policies|Grant|Grants|Capability|Capabilities|Tier|Constitution|Audit|Approval|Credential|Credentials|Secret|Secrets|Role|Roles|Acl|Token|Tokens|Tool|Tools|Memory|Budget)/;
    const hits: string[] = [];
    for (const f of files) for (const id of identifiersOf(f)) if (WRITE_OP.test(id)) hits.push(`${rel(f)}: ${id}`);
    expect(hits).toEqual([]);
    // Positiv kontroll: moenstret treffer det det skal.
    for (const id of ["setPolicy", "grantTools", "writeAudit", "signApproval", "issueToken", "updateConstitution"]) expect(WRITE_OP.test(id), id).toBe(true);
    for (const id of ["evaluatePublication", "validateToolRequirements", "planRecall", "routeExperts"]) expect(WRITE_OP.test(id), id).toBe(false);
  });
});

describe("K10(e): ingen parallelle eiere (D-EX-01: EX legger kun til skjema, adaptere og policy)", () => {
  it("ingen filnavn eller eksportert navn ligner sverm, Eval Lab, freshness-monitor, orkestrator, Policy Gateway, tenancy-, identitets-, credential- eller ACL-tjeneste", () => {
    const names: string[] = [];
    for (const f of files) {
      names.push(basename(f));
      for (const e of exportedNames(f)) names.push(`${basename(f)}#${e.name}`);
    }
    expect(names.length).toBeGreaterThan(200);
    expect(names.filter((n) => PARALLEL_OWNER.test(n))).toEqual([]);
    // Positiv kontroll.
    for (const n of ["swarm-runner.ts", "EvalLab", "FreshnessMonitor", "ResearchOrchestrator", "PolicyGateway", "tenancy-service", "CredentialStore", "AclService", "scheduler.ts", "cron.ts"]) expect(PARALLEL_OWNER.test(n), n).toBe(true);
    for (const n of ["freshness.ts", "evaluateFreshness", "router.ts", "recall.ts", "eval-gate.ts"]) expect(PARALLEL_OWNER.test(n), n).toBe(false);
  });

  it("D-396: ingen eksporterte Fake*/Scripted*/InMemory*/Mock*-klasser i src/", () => {
    const classes = files.flatMap((f) => exportedNames(f).filter((e) => e.kind === "class").map((e) => `${basename(f)}#${e.name}`));
    expect(classes.filter((c) => /#(?:Fake|Scripted|InMemory|Mock)/.test(c))).toEqual([]);
  });

  it("pakken er REN: ingen klokke, tilfeldighet, miljoe, nettverk, filsystem, timere eller prosesser", () => {
    const FORBIDDEN_ACCESS = new Set(["Date.now", "Math.random", "process.env", "process.argv", "process.cwd", "process.exit", "performance.now", "crypto.randomUUID", "crypto.getRandomValues", "console.log", "console.error"]);
    const FORBIDDEN_CALLS = new Set(["setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "fetch", "queueMicrotask", "eval", "require"]);
    const FORBIDDEN_IDENT = new Set(["XMLHttpRequest", "WebSocket", "EventSource", "Worker", "Atomics", "SharedArrayBuffer"]);
    const problems: string[] = [];
    for (const f of files) {
      for (const a of memberAccesses(f)) if (FORBIDDEN_ACCESS.has(a)) problems.push(`${basename(f)}: ${a}`);
      for (const c of callsTo(f, FORBIDDEN_CALLS)) problems.push(`${basename(f)}: ${c}()`);
      for (const id of identifiersOf(f)) if (FORBIDDEN_IDENT.has(id)) problems.push(`${basename(f)}: ${id}`);
      // `new Date()` uten argument = klokken. `new Date(x)` med en gitt verdi er ren.
      for (const n of newExpressions(f)) {
        if (n.name === "Date" && n.args === 0) problems.push(`${basename(f)}: new Date()`);
        if (n.name === "Function") problems.push(`${basename(f)}: new Function()`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("ingen feature-flagg eller miljoevariabler (pakken er et rent bibliotek uten runtime-kobling)", () => {
    const literals = files.flatMap((f) => stringLiterals(f).map((s) => `${basename(f)}: ${s}`));
    expect(literals.filter((l) => /\bJARVIS_[A-Z0-9_]+\b|\bEV_EXPERT\w*\b/.test(l))).toEqual([]);
  });

  it("index.ts re-eksporterer hver kildefil (ingen skjult/doed modul), og ingen modul eksporterer to ganger det samme navnet", () => {
    const indexImports = importsOf(join(PKG, "src", "index.ts")).filter((i) => i.kind === "export").map((i) => i.specifier.replace(/^\.\//, ""));
    const others = files.filter((f) => basename(f) !== "index.ts").map((f) => basename(f));
    expect(indexImports.sort()).toEqual([...others].sort());
    const all = files.filter((f) => basename(f) !== "index.ts").flatMap((f) => exportedNames(f).map((e) => e.name));
    const dup = all.filter((n, i) => all.indexOf(n) !== i);
    expect([...new Set(dup)]).toEqual([]);
  });
});
