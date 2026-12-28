import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { securityGatewayOptions } from "../src/security-gateway-wiring.ts";

/**
 * WP-F1, uavhengig review (PR #321) F4: api og worker MÅ alltid bygge produksjonsgatewayen med `classDPipeline: { enforce: true, ... }` (resten av klasse D-pipelinen - fersk lesing,
 * etterbetingelse, idempotensnøkkel, varsler - er avhengig av flagget; selve step-up-kravet håndheves nå uavhengig av det). Valget settes i den beskyttede `security-gateway-wiring.ts`
 * (sammen med credential-bindingen); vakten leser `main.ts` og `worker-main.ts` med TypeScript-parseren og krever at resultatet spres SIST i gatewayens opsjoner, fra den importerte funksjonen.
 * Navnene `securityGatewayOptions` og `ToolGateway` bindes NØYAKTIG én gang i hver fil (av den ene importen), så ingen lokal deklarasjon eller parameter kan skygge for dem.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const WIRING = "securityGatewayOptions";
/** Den eneste tillatte bindingen av hvert navn i en rotfil. */
const BINDINGS: ReadonlyArray<readonly [string, string]> = [[WIRING, "import:./security-gateway-wiring.ts"], ["ToolGateway", "import:@jarvis/tool-gateway"]];

/** Alle bindinger av `name` i filen: en import som `import:<modul>` (`:<eksportnavn>` ved omdøping), ellers nodetypen (variabel, parameter, destrukturering, funksjon, klasse). */
function bindingsOf(sf: ts.SourceFile, name: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    const named = (node as { name?: ts.Node }).name;
    if (named !== undefined && ts.isIdentifier(named) && named.text === name) {
      if (ts.isImportSpecifier(node)) out.push(`import:${(node.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text}${node.propertyName === undefined ? "" : `:${node.propertyName.getText(sf)}`}`);
      else if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)
        || ts.isImportClause(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) out.push(ts.SyntaxKind[node.kind] as string);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Vaktens funn for én rotfil (tom liste = riktig kobling). */
function findings(source: string): string[] {
  const sf = ts.createSourceFile("root.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const gateways: ts.NewExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "ToolGateway") gateways.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let aliased = false;
  const refs = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "ToolGateway" && !ts.isImportSpecifier(node.parent) && !ts.isTypeReferenceNode(node.parent) && !(ts.isNewExpression(node.parent) && node.parent.expression === node)) aliased = true;
    ts.forEachChild(node, refs);
  };
  refs(sf);
  if (aliased) return ["ToolGateway brukes til annet enn konstruksjon (alias)"];
  if (gateways.length !== 1) return [`forventet nøyaktig én ToolGateway, fant ${gateways.length}`];
  const options = gateways[0]!.arguments?.[5];
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return ["opsjonene er ikke en objektliteral"];
  const out: string[] = [];
  for (const [name, only] of BINDINGS) {
    const found = bindingsOf(sf, name);
    if (found.length !== 1 || found[0] !== only) out.push(`${name} må bindes nøyaktig én gang, av ${only} (fant ${found.join(", ") || "ingen"})`);
  }
  const last = options.properties.at(-1);
  const isWiring = (e: ts.Expression): boolean => ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === WIRING;
  if (last === undefined || !ts.isSpreadAssignment(last) || !isWiring(last.expression)) out.push(`siste opsjon er ikke ...${WIRING}(...)`);
  for (const property of options.properties) {
    const name = property.name !== undefined && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined;
    if (name === "classDPipeline" || name === "credentialBinding" || name === "ledgerReservationBinding") out.push(`${name} settes utenom ${WIRING}`);
  }
  return out;
}

describe("produksjonsgatewayen i api og worker bygges alltid med klasse D-pipelinen påslått", () => {
  it("securityGatewayOptions: klasse D-pipelinen er påslått, og credential-bindingen har eierens person og tenanter og NØYAKTIG ÉN intern ref (business-refen)", () => {
    const options = securityGatewayOptions({ classD: {}, owner_person_id: "p-eier", owner_tenants: ["t-a", "t-b"] });
    expect(options.classDPipeline).toEqual({ enforce: true });
    expect(options.credentialBinding.owner_person_id).toBe("p-eier");
    expect(options.credentialBinding.owner_tenants).toEqual(["t-a", "t-b"]);
    expect([...options.credentialBinding.internalRefs]).toEqual([BUSINESS_INTERNAL_CREDENTIAL_REF]);
    expect(Object.keys(options).sort()).toEqual(["classDPipeline", "credentialBinding", "ledgerReservationBinding"]);
    expect(securityGatewayOptions({ classD: { approvalSummary: true }, owner_person_id: "p", owner_tenants: [] }).classDPipeline).toEqual({ enforce: true, approvalSummary: true });
    // inndata kan aldri slå av `enforce`, uansett hva den bærer
    expect(securityGatewayOptions({ classD: { enforce: false } as never, owner_person_id: "p", owner_tenants: [] }).classDPipeline).toEqual({ enforce: true });
  });

  for (const file of ["main.ts", "worker-main.ts"]) {
    it(`${file}: \`new ToolGateway(...)\` sprer \`securityGatewayOptions(...)\` SIST i opsjonene`, () => {
      expect(findings(readFileSync(join(SRC, file), "utf8"))).toEqual([]);
    });
  }

  it("vakten er selv prøvd: fjernet spredning, en senere opsjon eller en direkte klasse D-opsjon gir funn", () => {
    const main = readFileSync(join(SRC, "main.ts"), "utf8");
    const spread = /\.\.\.securityGatewayOptions\(\{[^\n]*\}\)\n/;
    expect(main).toMatch(spread);
    expect(findings(main.replace(spread, "\n"))).not.toEqual([]);
    expect(findings(main.replace(spread, (m) => `${m.trimEnd()},\n    classDPipeline: { enforce: false }\n`))).not.toEqual([]);
    expect(findings(main.replace("./security-gateway-wiring.ts", "./annen-kobling.ts"))).not.toEqual([]);
    // en annen binding av de samme navnene (lokal variabel, parameter, annen importkilde) gir funn
    expect(findings(`${main}\nfunction skygge() {\n  const ${WIRING} = () => ({});\n  return ${WIRING};\n}\n`)).not.toEqual([]);
    expect(findings(`${main}\nconst skygge = (${WIRING}: () => object) => ${WIRING}();\n`)).not.toEqual([]);
    expect(findings(main.replace('from "@jarvis/tool-gateway";', 'from "./annen-gateway.ts";'))).not.toEqual([]);
  });
});
