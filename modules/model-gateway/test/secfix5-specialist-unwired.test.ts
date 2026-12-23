import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";

/**
 * WP-SECFIX5 (P7): `delegate_code_task` (spesialist-delegeringen, `specialist-delegation.ts`) forblir UTEN kaller. Det nøstede sky-kallet bruker en hardkodet PUBLIC-sensitivitet og går utenom `paid_models_allowed`/Policy Gateway
 * (JARVIS-035, fryst av remedieringen D-355) - hver ny kaller åpner en vei som ikke bærer taint, bekreftelse eller sensitivitet videre. De eksisterende vaktene dekker bare `main.ts`/`worker-main.ts` (`check-containment`) og `main.ts` (`d355-specialist-delegation-wiring`);
 * denne dekker ALLE kodemapper (`src` og `scripts` i hver pakke under `apps`, `modules` og `packages`, samt `ops/`), og er en statisk, deterministisk kontroll (ingen avhengighet av prompttekst). Kildene leses med TypeScript-parseren (ikke regex): kommentarer finnes ikke i treet, og
 * kommentartegn inne i en streng skjuler ingenting.
 *
 * Regelen: bortsett fra selve definisjonsfilen og den rene re-eksporten i `modules/model-gateway/src/index.ts` skal INGEN kildefil nevne `createSpecialistDelegationExecutor`, `SPECIALIST_DELEGATION_TOOLS`, `DELEGATE_CODE_TASK_TOOL_NAME`
 * eller importere `specialist-delegation`. En kaller kan KUN tillates ved å føre den opp i `ALLOWED_CALLERS` under (en bevisst endring i denne testen, synlig i review), og en tillatt kaller MÅ gå gjennom `MeshToolExecutor`
 * (modulen skal «komponeres SAMMEN MED» den, aldri i stedet for den - se filhodet i `specialist-delegation.ts`).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SRC_PARENTS = ["apps", "modules", "packages"];
const CODE_DIRS = ["src", "scripts"];
const DEFINITION = "modules/model-gateway/src/specialist-delegation.ts";
const REEXPORT = "modules/model-gateway/src/index.ts";
/** Vaktskript som LISTER navnene som forbudte (kun som strenger, aldri som identifikatorer). */
const GUARD_FILES: readonly string[] = ["ops/security/check-containment.mjs"];
/** Tom ved beslutning (D-355 er fryst). En kaller føres opp her KUN etter en ny, navngitt beslutning der delegeringen er policy-/budsjettstyrt. */
const ALLOWED_CALLERS: readonly string[] = [];

const REFERENCE = /\b(createSpecialistDelegationExecutor|SPECIALIST_DELEGATION_TOOLS|DELEGATE_CODE_TASK_TOOL_NAME)\b|specialist-delegation/;

export interface SourceFile { path: string; text: string }

interface Reference { node: ts.Node; name: string; literal: boolean }

const scriptKind = (path: string): ts.ScriptKind => (/\.(js|mjs|cjs)$/.test(path) ? ts.ScriptKind.JS : path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Alle navnehenvisninger i koden (identifikatorer og strenger/mønstre), pluss om `MeshToolExecutor` nevnes. */
function scan(file: SourceFile): { refs: Reference[]; usesExecutor: boolean } {
  const source = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true, scriptKind(file.path));
  const refs: Reference[] = [];
  let usesExecutor = false;
  const visit = (node: ts.Node): void => {
    const literal = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isRegularExpressionLiteral(node);
    if (ts.isIdentifier(node) || literal) {
      const text = (node as ts.Identifier | ts.LiteralLikeNode).text;
      if (text === "MeshToolExecutor") usesExecutor = true;
      const match = REFERENCE.exec(text);
      if (match) refs.push({ node, name: match[0], literal });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { refs, usesExecutor };
}

/** Står henvisningen inne i en `export ... from "./specialist-delegation.ts"`? */
function inPureReexport(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (ts.isExportDeclaration(current)) return current.moduleSpecifier !== undefined && ts.isStringLiteral(current.moduleSpecifier) && current.moduleSpecifier.text === "./specialist-delegation.ts";
  }
  return false;
}

/** Returns one message per violation. `files` use forward-slash paths relative to the repo root. */
export function findSpecialistViolations(files: ReadonlyArray<SourceFile>, allowed: readonly string[] = ALLOWED_CALLERS): string[] {
  const violations: string[] = [];
  for (const file of files) {
    if (file.path === DEFINITION) continue;
    const { refs, usesExecutor } = scan(file);
    const code = GUARD_FILES.includes(file.path) ? refs.filter((r) => !r.literal) : refs;
    if (code.length === 0) continue;
    const names = [...new Set(code.map((r) => r.name))].join(", ");
    if (file.path === REEXPORT) {
      // kun den rene re-eksporten: ingen kall, ingen import til eget bruk
      const stray = code.filter((r) => !inPureReexport(r.node));
      if (stray.length > 0) violations.push(`${file.path}: mer enn en ren re-eksport av specialist-delegation (${stray[0]!.name})`);
      continue;
    }
    if (!allowed.includes(file.path)) {
      violations.push(`${file.path}: kaller/importerer spesialist-delegeringen (${names}) - den skal forbli uten kaller (D-355 fryst, JARVIS-035); en kaller krever en ny beslutning og en oppføring i ALLOWED_CALLERS`);
      continue;
    }
    if (!usesExecutor) violations.push(`${file.path}: en tillatt kaller må gå gjennom MeshToolExecutor, men nevner den ikke`);
  }
  return violations;
}

function listSources(dir: string, out: SourceFile[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "test" || name === "tests") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) listSources(full, out);
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name) && !/\.d\.ts$/.test(name)) out.push({ path: relative(ROOT, full).split(sep).join("/"), text: readFileSync(full, "utf8") });
  }
}

function collectRealSources(): SourceFile[] {
  const files: SourceFile[] = [];
  for (const parent of SRC_PARENTS) {
    for (const pkg of readdirSync(join(ROOT, parent))) {
      for (const sub of CODE_DIRS) {
        const dir = join(ROOT, parent, pkg, sub);
        try { if (statSync(dir).isDirectory()) listSources(dir, files); } catch { /* pakken har ingen slik mappe */ }
      }
    }
  }
  listSources(join(ROOT, "ops"), files);
  return files;
}

describe("P7: delegate_code_task forblir uten kaller (statisk vakt over alle kodemapper)", () => {
  it("den ekte kildekoden: ingen fil utenom definisjonen og den rene re-eksporten nevner spesialist-delegeringen, og vakten ser faktisk alle kodemappene", () => {
    const files = collectRealSources();
    // vakten ser faktisk koden (ellers ville en tom skanning gitt et falskt «grønt»)
    expect(files.length).toBeGreaterThan(300);
    for (const must of [DEFINITION, REEXPORT, "apps/api/src/main.ts", "apps/api/src/conversation.ts", "modules/tool-gateway/src/mesh-bridge.ts", "packages/contracts/src/index.ts", "apps/api/scripts/bo11-live.ts", "modules/core/scripts/check-schema-classes.ts", "packages/contracts/scripts/program-index.ts", ...GUARD_FILES]) {
      expect(files.some((f) => f.path === must), must).toBe(true);
    }
    expect(findSpecialistViolations(files)).toEqual([]);
    expect(ALLOWED_CALLERS).toEqual([]);
  }, 90_000);

  it("re-eksporten i index.ts er ren (kun `export ... from ./specialist-delegation.ts`)", () => {
    const index = readFileSync(join(ROOT, REEXPORT), "utf8");
    expect(index).toMatch(/export\s+(\*|\{[^}]*\})\s+from\s+["']\.\/specialist-delegation\.ts["']/);
  });

  describe("detektoren (syntetiske kilder)", () => {
    const file = (path: string, text: string): SourceFile => ({ path, text });

    it("en kaller i en vilkårlig src-fil gir brudd - både import, bruk og modulstien alene", () => {
      for (const text of [
        'import { createSpecialistDelegationExecutor } from "@jarvis/model-gateway";\nconst e = createSpecialistDelegationExecutor(gateway);',
        "const tools = [...SPECIALIST_DELEGATION_TOOLS];",
        'if (call.tool_name === DELEGATE_CODE_TASK_TOOL_NAME) { return run(call); }',
        'import("../../model-gateway/src/specialist-delegation.ts");'
      ]) {
        expect(findSpecialistViolations([file("apps/api/src/ny-kaller.ts", text)]), text).toHaveLength(1);
      }
    });

    it("en kaller som BARE går via MeshToolExecutor er fortsatt et brudd uten oppføring i ALLOWED_CALLERS (unwired er strengere enn «via MeshToolExecutor»)", () => {
      const text = 'const e = new MeshToolExecutor(gateway, id, 20_000, surface); const s = createSpecialistDelegationExecutor(model);';
      expect(findSpecialistViolations([file("apps/api/src/main.ts", text)])).toHaveLength(1);
    });

    it("en tillatt kaller må gå gjennom MeshToolExecutor: uten den er det et brudd, med den er det rent", () => {
      const path = "apps/api/src/komponert.ts";
      expect(findSpecialistViolations([file(path, "const s = createSpecialistDelegationExecutor(model);")], [path])).toEqual([`${path}: en tillatt kaller må gå gjennom MeshToolExecutor, men nevner den ikke`]);
      expect(findSpecialistViolations([file(path, "const m = new MeshToolExecutor(g, i, 1, s); const d = createSpecialistDelegationExecutor(model);")], [path])).toEqual([]);
    });

    it("kommentarer teller ikke (linje- og blokkommentarer), og en tekst uten referanser er ren", () => {
      const text = ['// createSpecialistDelegationExecutor er fryst (D-355)', "/* SPECIALIST_DELEGATION_TOOLS", " * DELEGATE_CODE_TASK_TOOL_NAME */", "const x = 1; // specialist-delegation"].join("\n");
      expect(findSpecialistViolations([file("apps/api/src/main.ts", text)])).toEqual([]);
      expect(findSpecialistViolations([file("apps/api/src/main.ts", "const x = 1;")])).toEqual([]);
    });

    it("kommentartegn inne i en streng skjuler ikke en henvisning som står i koden", () => {
      for (const text of [
        'const a = "/*";\ncreateSpecialistDelegationExecutor(model);\nconst b = "*/";',
        'const u = "a//b"; const e = createSpecialistDelegationExecutor(model);',
        'const t = `x ${createSpecialistDelegationExecutor(model)} y`;'
      ]) {
        expect(findSpecialistViolations([file("apps/api/src/ny-kaller.ts", text)]), text).toHaveLength(1);
      }
    });

    it("en vaktfil får bare NEVNE navnene som strenger: en identifikator eller et kall er fortsatt et brudd", () => {
      const guard = GUARD_FILES[0]!;
      expect(findSpecialistViolations([file(guard, 'const forbidden = ["SPECIALIST_DELEGATION_TOOLS", "createSpecialistDelegationExecutor"];')])).toEqual([]);
      expect(findSpecialistViolations([file(guard, "createSpecialistDelegationExecutor(model);")])).toHaveLength(1);
      expect(findSpecialistViolations([file("ops/security/annet.mjs", 'const forbidden = ["SPECIALIST_DELEGATION_TOOLS"];')])).toHaveLength(1);
    });

    it("definisjonsfilen er unntatt, og re-eksporten i index.ts er bare ok når den er ren", () => {
      expect(findSpecialistViolations([file(DEFINITION, "export function createSpecialistDelegationExecutor() {}")])).toEqual([]);
      expect(findSpecialistViolations([file(REEXPORT, 'export * from "./specialist-delegation.ts";')])).toEqual([]);
      expect(findSpecialistViolations([file(REEXPORT, 'export * from "./specialist-delegation.ts";\nexport const e = createSpecialistDelegationExecutor;')])).toHaveLength(1);
      expect(findSpecialistViolations([file(REEXPORT, 'import { SPECIALIST_DELEGATION_TOOLS } from "./specialist-delegation.ts";\nuse(SPECIALIST_DELEGATION_TOOLS);')])).toHaveLength(1);
    });
  });
});
