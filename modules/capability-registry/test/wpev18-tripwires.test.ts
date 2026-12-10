import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CAPABILITY_E_CLASSES } from "@jarvis/contracts";
import { EvChangeClassSchema } from "@jarvis/self-modification";
import { exportedNames, importsOf, PKG, readFiles, ROOT, walk, rel } from "./support/ast.ts";

/**
 * WP-EV18 K10: TRIPWIRES. Hver test låser en grense som skal holde også når noen senere endrer koden: (a) ingen annen tabell/modul har et skill-/capability-register, (b) ingen skill-livssyklus utenfor registeret,
 * (c) pakken har ingen leverandør-, nettverks- eller fs-import og leser ikke klokken selv, (d) pakken importerer ikke policy-skrive-API-et eller owner-controls, (e) kontraktflaten har ingen skrivemetode for ACTIVE,
 * (f) E-klassene har paritet med EV-0-konstitusjonen.
 */
const MIGRATIONS = join(ROOT, "modules", "core", "src", "db", "migrations");
const MIGRATION_FILES = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const REGISTRY_MIGRATION = "284_capability_registry.sql";
const migrationText = (name: string): string => readFileSync(join(MIGRATIONS, name), "utf8");
const CONTRACT_FILE = "packages/contracts/src/capability-registry.ts";

const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

describe("(a) ingen annen tabell eller modul har et skill-/capability-register", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "config", "program", "manifest.json"), "utf8")) as { exclusive_names: Array<{ id: string; pattern: string; allowed_owner_patterns: string[] }> };

  it("PGA-regelen `single-capability-registry` er uendret (mønster og eneste lovlige eier)", () => {
    const rule = manifest.exclusive_names.find((r) => r.id === "single-capability-registry");
    expect(rule?.pattern).toBe("(^|_)(skills?|capabilit(y|ies))_(registry|registries|register)($|_)");
    expect(rule?.allowed_owner_patterns).toEqual(["^ev\\.capability-registry$"]);
  });

  it("alle tabeller som treffer regelens mønster er registerets egne, og nøyaktig de fire", () => {
    const rule = manifest.exclusive_names.find((r) => r.id === "single-capability-registry")!;
    const pattern = new RegExp(rule.pattern);
    const tables: Array<{ file: string; name: string }> = [];
    for (const file of MIGRATION_FILES) for (const m of migrationText(file).matchAll(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gim)) tables.push({ file, name: m[1]! });
    const matching = tables.filter((t) => pattern.test(t.name));
    expect(matching.map((t) => t.name).sort()).toEqual(["capability_registry_review_requests", "capability_registry_skills", "capability_registry_transitions", "capability_registry_versions"]);
    for (const t of matching) expect(t.file).toBe(REGISTRY_MIGRATION);
  });

  it("ingen NY tabell har `skill` eller `capabilit` i navnet (kun de kjente: den eldre `capabilities`, registerets fire og MC-4bs `succession_capabilities`)", () => {
    const names = new Set<string>();
    for (const file of MIGRATION_FILES) for (const m of migrationText(file).matchAll(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gim)) names.add(m[1]!);
    const related = [...names].filter((n) => /skill|capabilit/.test(n)).sort();
    // WP-MC4b (migrasjon 167): `succession_capabilities` er IKKE et skill-/capability-register: den holder de tidsbegrensede nødtilgangene en custodian får etter en godkjent succession (lukket liste, alltid utløpt innen 30 døgn, kun tilbakekall).
    // Navnet er kjent og vurdert her; en ny tabell med et slikt navn må fortsatt vurderes eksplisitt (lagt til i listen under).
    expect(related).toEqual(["capabilities", "capability_registry_review_requests", "capability_registry_skills", "capability_registry_transitions", "capability_registry_versions", "succession_capabilities"]);
  });

  it("ingen annen modul eksporterer et skill-register, og `CapabilityRegistry` finnes kun som modellprofil-registeret i model-gateway", () => {
    const files = readFiles(["modules", "apps", "packages"]).filter((f) => /\/src\//.test(f.path) && !f.path.startsWith("modules/capability-registry/") && f.path !== CONTRACT_FILE);
    const skillRegisters: string[] = [];
    const capabilityRegistries: string[] = [];
    for (const f of files) {
      if (!/Skill|Registry|Register/.test(f.text)) continue;
      for (const name of exportedNames(f.text, f.path).names) {
        if (/Skill(Registry|Register|Store|Library|Catalog|Ledger)/i.test(name)) skillRegisters.push(`${f.path}:${name}`);
        if (/Capability(Registry|Register)/.test(name)) capabilityRegistries.push(`${f.path}:${name}`);
      }
    }
    expect(skillRegisters).toEqual([]);
    expect(capabilityRegistries).toEqual(["modules/model-gateway/src/capability-registry.ts:CapabilityRegistry"]);
  });
});

describe("(b) ingen skill-livssyklus (og ingen ACTIVE-tilstand eller -kolonne) utenfor registeret", () => {
  // HF6-konsumentens minimumskontrakt (CI0) speiler tilstandsordforrådet i `CapabilityStateChanged` (lese-siden); den eier ingen livssyklus. Kun disse to eksakte filene er unntatt, og unntaket er pinnet under.
  const CI0_CONSUMER_FILES = ["packages/contracts/src/learning-events.ts", "packages/contracts/test/wpci0-events.test.ts"];

  it("ordforrådet `DISCOVERED` finnes kun i registerets egne filer (migrasjon, kontrakt, pakke) og CI0s konsumentminimum", () => {
    const hits: string[] = [];
    for (const f of readFiles(["modules", "apps", "packages", "ops", "infra"], /\.(ts|tsx|mts|js|mjs|sql|json|ya?ml)$/)) {
      if (f.path.startsWith("modules/capability-registry/") || f.path === CONTRACT_FILE || f.path.endsWith(`/migrations/${REGISTRY_MIGRATION}`) || CI0_CONSUMER_FILES.includes(f.path)) continue;
      if (/["'`]DISCOVERED["'`]/.test(f.text)) hits.push(f.path);
    }
    for (const file of MIGRATION_FILES) if (file !== REGISTRY_MIGRATION && /'DISCOVERED'/.test(migrationText(file))) hits.push(`migrations/${file}`);
    expect(hits).toEqual([]);
  });

  it("CI0-unntaket er snevert: de to filene definerer ingen kanttabell, ingen overgangsfunksjon, ingen registertabell og importerer aldri registeret", () => {
    for (const path of CI0_CONSUMER_FILES) {
      const text = stripComments(readFileSync(join(ROOT, path), "utf8"));
      expect(text, path).not.toMatch(/EDGE_RULES|assessEdge|capability_registry_|@jarvis\/capability-registry/);
    }
  });

  it("ingen migrasjon utenom registerets innfører en kolonne som bærer en skill-tilstand", () => {
    const column = /^\s*(?:ALTER\s+TABLE[^\n]*ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?|\s{2})((?:skill|learned_skill|ev_capability)_(?:state|status|lifecycle|active)|active_skill|skill_active)\b/gim;
    for (const file of MIGRATION_FILES) {
      if (file === REGISTRY_MIGRATION) continue;
      expect([...migrationText(file).matchAll(column)].map((m) => m[1]), file).toEqual([]);
    }
  });

  it("selv registerets egne tabeller har INGEN tilstandskolonne: nåtilstand er siste overgang (ingen kopi å drifte fra)", () => {
    const sql = migrationText(REGISTRY_MIGRATION);
    const blocks = [...sql.matchAll(/CREATE\s+TABLE\s+(capability_registry_[a-z_]+)\s*\(([\s\S]*?)\n\);/g)];
    expect(blocks.map((b) => b[1]).sort()).toEqual(["capability_registry_review_requests", "capability_registry_skills", "capability_registry_transitions", "capability_registry_versions"]);
    for (const [, table, body] of blocks) {
      const columns = [...body!.matchAll(/^\s{2}([a-z_][a-z0-9_]*)\s+(?:text|bigint|integer|boolean|timestamptz|jsonb|uuid)\b/gm)].map((m) => m[1]!);
      expect(columns.length, table).toBeGreaterThanOrEqual(5);
      for (const c of columns) expect(c, `${table}.${c}`).not.toMatch(/^(state|status|active|is_active|current_state|lifecycle)$/);
    }
    expect(sql).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(MATERIALIZED\s+)?VIEW/i);
  });
});

describe("(c)/(d) pakkens kildekode har ingen leverandør-, nettverks-, fs- eller klokke-avhengighet, og ingen policy-/eier-kontroll-import", () => {
  const SRC = walk(join(PKG, "src"));
  const ALLOWED_EXTERNAL = new Set(["node:crypto", "zod", "pg", "@jarvis/contracts", "@jarvis/core"]);

  it("hver import er relativ eller i den lukkede listen (`pg` kun som typeimport)", () => {
    expect(SRC.length).toBeGreaterThanOrEqual(10);
    for (const file of SRC) {
      for (const ref of importsOf(readFileSync(file, "utf8"), file)) {
        const where = `${rel(file)}: ${ref.kind} ${String(ref.specifier)}`;
        expect(ref.specifier, where).not.toBeNull();
        const s = ref.specifier!;
        if (s.startsWith("./")) continue;
        expect(ALLOWED_EXTERNAL.has(s), where).toBe(true);
        if (s === "pg") expect(ref.typeOnly, where).toBe(true);
      }
    }
  });

  it("ingen av de eksplisitt forbudte avhengighetene (leverandør-SDK, nettverk, fs, policy, owner-controls, connector-/modell-/verktøylag)", () => {
    const FORBIDDEN = [
      "node:fs", "fs", "node:fs/promises", "fs/promises", "node:net", "node:http", "node:https", "node:http2", "node:tls", "node:dns", "node:dgram", "node:child_process", "child_process", "node:worker_threads", "node:vm",
      "undici", "axios", "node-fetch", "got", "ws", "@anthropic-ai/sdk", "openai", "stripe", "@octokit/rest", "googleapis", "@supabase/supabase-js",
      "@jarvis/policy", "@jarvis/owner-controls", "@jarvis/tool-gateway", "@jarvis/connector-sdk", "@jarvis/model-gateway", "@jarvis/self-modification", "@jarvis/governance", "@jarvis/executive"
    ];
    for (const file of SRC) {
      const specifiers = importsOf(readFileSync(file, "utf8"), file).map((r) => r.specifier);
      for (const f of FORBIDDEN) expect(specifiers, `${rel(file)} importerer ${f}`).not.toContain(f);
    }
  });

  it("ingen nettverkskall, miljøvariabler, tilfeldighet eller egen klokke i kildekoden (kun injiserte porter; standardene bor i ports.ts)", () => {
    for (const file of SRC) {
      const code = stripComments(readFileSync(file, "utf8")).replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
      const name = rel(file).replace("modules/capability-registry/src/", "");
      for (const banned of [/\bfetch\s*\(/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\bprocess\.env\b/, /\bMath\.random\s*\(/, /\beval\s*\(/, /\bnew\s+Function\s*\(/, /\brequire\s*\(/]) {
        expect(banned.test(code), `${name}: ${String(banned)}`).toBe(false);
      }
      if (name !== "ports.ts") {
        expect(/\bnew\s+Date\s*\(\s*\)/.test(code), `${name}: new Date()`).toBe(false);
        expect(/\bDate\.now\s*\(/.test(code), `${name}: Date.now()`).toBe(false);
        expect(/\brandomUUID\b|\brandomBytes\b/.test(code), `${name}: egen tilfeldighet`).toBe(false);
      }
    }
  });

  it("modulen skriver til databasen kun gjennom tenant-transaksjoner (`withTenantTransaction`) og aldri med en rå pool-spørring", () => {
    for (const file of SRC) {
      const code = stripComments(readFileSync(file, "utf8"));
      expect(/\bpool\.query\s*\(/.test(code), rel(file)).toBe(false);
      expect(/\bpool\.connect\s*\(/.test(code), rel(file)).toBe(false);
    }
  });
});

describe("(e) kontraktflaten har ingen skrivemetode for ACTIVE", () => {
  const contract = readFileSync(join(ROOT, CONTRACT_FILE), "utf8");
  const { names, members } = exportedNames(contract, CONTRACT_FILE);

  it("lese-grensesnittet har en LUKKET liste metoder, og ingen av dem endrer en tilstand", () => {
    expect(members["CapabilityRegistryReader"]).toEqual(["get", "head", "list", "requestReview", "stateOf", "transitionsSince"]);
  });

  it("portene er smale: aktiveringsautoriteten kun verifiserer, katalogen kun leser", () => {
    expect(members["ActivationAuthorityPort"]).toEqual(["verify"]);
    expect(members["CapabilityCatalogPort"]).toEqual(["entries", "gaps"]);
  });

  it("ingen eksportert funksjon eller klasse i kontraktfilen har et skrive-/aktiveringsverb", () => {
    const callables = names.filter((n) => /^[a-z]/.test(n));
    for (const n of callables) expect(n, n).not.toMatch(/^(activate|deactivate|approve|promote|transition|register|seed|setActive|deprecate|insert|write|update|delete|set)/i);
    // de eneste kjørbare eksportene: rene funksjoner (kjede-hash og verifisering, visning til kjederad, hendelsesversjon, ref-regel, nøkkelprefiks og årsaks-vakt). Ingen av dem endrer noe, og en ny må legges til BEVISST her.
    expect([...callables].sort()).toEqual([
      "capabilityChainHash", "capabilityChainRowOfView", "capabilityEventVersion", "capabilityTraceRefProblem", "capabilityVersionFromEvent", "isActivationRejectionReason", "isReservedCapabilityKey", "verifyCapabilityChain"
    ]);
  });

  it("ingen annen fil i contracts eksporterer en funksjon som aktiverer en skill eller capability", () => {
    for (const f of readFiles(["packages/contracts/src"])) {
      for (const n of exportedNames(f.text, f.path).names) expect(n, `${f.path}:${n}`).not.toMatch(/^(activate|setActive|enable|promote)(Skill|Capability|EvCapability)/i);
    }
  });

  it("`CapabilityStateChanged` bærer kun refs/enum/versjon (ingen innholdsfelt) og krever at tilstanden faktisk endres", () => {
    const body = /export const CapabilityStateChangedPayloadSchema[\s\S]*?\.strict\(\)/.exec(contract)?.[0] ?? "";
    for (const field of ["ev_capability_id", "prior_state", "new_state", "capability_version", "policy_refs"]) expect(body).toContain(field);
    expect(body.match(/^\s{4}[a-z_]+:/gm)?.length).toBe(5);
    expect(contract).toContain("p.prior_state !== p.new_state");
  });
});

describe("(f) E-klassene har paritet med EV-0-konstitusjonen", () => {
  it("`CAPABILITY_E_CLASSES` er nøyaktig `EvChangeClassSchema` (E0..E3, i samme rekkefølge)", () => {
    expect([...CAPABILITY_E_CLASSES]).toEqual(EvChangeClassSchema.options);
  });

  it("registreringsklassene er E1 og E2: E0 og E3 kan ikke være aktiveringsklasse for en ny skill", async () => {
    const { CAPABILITY_REGISTRABLE_CLASSES, CAPABILITY_ACTIVATION_CLASSES } = await import("@jarvis/contracts");
    expect([...CAPABILITY_REGISTRABLE_CLASSES]).toEqual(["E1", "E2"]);
    expect([...CAPABILITY_ACTIVATION_CLASSES]).toEqual(["E1", "E2", "E3"]);
    for (const c of CAPABILITY_ACTIVATION_CLASSES) expect(EvChangeClassSchema.options).toContain(c);
  });
});
