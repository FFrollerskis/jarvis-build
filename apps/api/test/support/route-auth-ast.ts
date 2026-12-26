import ts from "typescript";

/**
 * WP-SECFIX6 (R8b): ren kildeanalyse av hva en rute-blokk faktisk gjør (ingen I/O: `routeBlocks` tar kildeteksten, slik at analysen kan prøves mot syntetisk kode). Brukes av
 * `secfix6-route-auth-register.test.ts` til å sammenligne registerets auth-klasse per rute med koden.
 *
 * En rute-blokk er `if`-setningen hvis betingelse nevner rutens sti-literal (og, i `server.ts`, `"POST"`, siden samme sti også er en GET-side). Blokken analyseres for tre egenskaper:
 *  - eier:   kall til `requireOwner`/`assertOwner`, eller en innebygd sammenligning mot den konfigurerte eieren (`deps.owner.person_id`) som også ser på `delegation_id`.
 *            En ren `ownerGate`-lesing teller IKKE (den brukes også til å filtrere svar og merke opphav uten å avvise noen).
 *  - step-up: kall til `stepUpDenial`/`ownerStepUpDenial`/`actionRequiresStepUp`.
 *  - grant:  kall som løser et grant (`authedRequest`/`resolveFromGrant`/`grantBodyOrReject`/`authed`/`validateVoiceGrant`).
 * Kjent grense: analysen ser kall i blokken, ikke hva som håndheves i funksjonene de kaller; kravet som håndheves i gatewayen/tjenesten må derfor stå i registerets `route_auth_by`.
 */
export interface BlockFacts {
  readonly path: string;
  readonly line: number;
  readonly owner: boolean;
  readonly stepUp: boolean;
  readonly grant: boolean;
  readonly text: string;
  /** Antall av de søkte stiene som deler nøyaktig denne blokken (`>1` = delt blokk: egenskapene gjelder blokken, ikke én sti). */
  readonly sharedBy: number;
}

const OWNER_CALLS: ReadonlySet<string> = new Set(["requireOwner", "assertOwner"]);
const STEP_UP_CALLS: ReadonlySet<string> = new Set(["stepUpDenial", "ownerStepUpDenial", "actionRequiresStepUp"]);
// `validateVoiceGrant` (WP-SECFIX20): løser og avgjør et talegrant i `VoiceSessionAuthority` uten å utstede noe (ren lesing for Voice Gateway).
const GRANT_CALLS: ReadonlySet<string> = new Set(["authedRequest", "resolveFromGrant", "grantBodyOrReject", "authed", "validateVoiceGrant"]);
/** Innebygd eier-sammenligning: konfigurert eier OG `delegation_id` i samme blokk. */
const INLINE_OWNER = /\bdeps\.owner!?\.person_id\b[\s\S]*\bdelegation_id\b/;

function calleeNames(node: ts.Node): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      if (ts.isIdentifier(e)) out.add(e.text);
      else if (ts.isPropertyAccessExpression(e)) out.add(e.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

const anyOf = (names: ReadonlySet<string>, wanted: ReadonlySet<string>): boolean => [...names].some((n) => wanted.has(n));

export function routeBlocks(file: string, text: string, paths: readonly string[], options: { readonly requirePost: boolean }): Map<string, BlockFacts> {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const raw = new Map<string, { facts: Omit<BlockFacts, "sharedBy">; start: number }>();
  const visit = (n: ts.Node): void => {
    if (ts.isIfStatement(n)) {
      const cond = n.expression.getText(sf);
      for (const path of paths) {
        if (raw.has(path)) continue;
        if (!cond.includes(`"${path}"`)) continue;
        if (options.requirePost && !cond.includes('"POST"')) continue;
        const block = n.thenStatement;
        const names = calleeNames(block);
        const blockText = block.getText(sf);
        raw.set(path, {
          start: n.getStart(sf),
          facts: {
            path, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text: blockText,
            owner: anyOf(names, OWNER_CALLS) || INLINE_OWNER.test(blockText), stepUp: anyOf(names, STEP_UP_CALLS), grant: anyOf(names, GRANT_CALLS)
          }
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const perStart = new Map<number, number>();
  for (const { start } of raw.values()) perStart.set(start, (perStart.get(start) ?? 0) + 1);
  return new Map([...raw].map(([path, { facts, start }]) => [path, { ...facts, sharedBy: perStart.get(start) ?? 1 }]));
}

export type RouteAuth = "eier+step-up" | "eier" | "grant" | "anonym";
export const ROUTE_AUTH_VALUES: readonly RouteAuth[] = ["eier+step-up", "eier", "grant", "anonym"];

/**
 * Avvik mellom en påstand (`claim`) og det koden viser (`facts`). `by` = registerets `route_auth_by` for ruten (hvor kravet håndheves når det ikke er et kall i selve blokken).
 *  - eier+step-up: blokken har step-up; eier står i blokken ELLER forklares i `by`.
 *  - eier:         blokken har eier ELLER `by` forklarer hvor det håndheves; grant løses i blokken.
 *  - grant:        grant løses i blokken, og blokken avviser ikke ikke-eiere (`owner` = false), ellers er registeret for svakt.
 *  - anonym:       ingen grant løses i blokken, og `by` sier hva som autentiserer kallet.
 */
export function claimProblems(route: string, claim: RouteAuth, facts: BlockFacts, by: string | undefined): string[] {
  const problems: string[] = [];
  const explained = by !== undefined && by.length >= 20;
  if (claim === "eier+step-up") {
    if (!facts.stepUp) problems.push(`${route}: påstår eier+step-up, men blokken har ingen step-up (${facts.line})`);
    if (!facts.owner && !explained) problems.push(`${route}: påstår eier, men blokken har ingen eierport og route_auth_by mangler`);
  } else if (claim === "eier") {
    if (!facts.owner && !explained) problems.push(`${route}: påstår eier, men blokken har ingen eierport og route_auth_by mangler`);
    if (!facts.grant) problems.push(`${route}: blokken løser ikke et grant (${facts.line})`);
  } else if (claim === "grant") {
    if (!facts.grant) problems.push(`${route}: påstår grant, men blokken løser ikke et grant (${facts.line})`);
    if (facts.owner) problems.push(`${route}: blokken krever eier, men registeret sier grant (${facts.line})`);
  } else {
    if (facts.grant) problems.push(`${route}: påstår anonym, men blokken løser et grant (${facts.line})`);
    if (!explained) problems.push(`${route}: anonym krever route_auth_by som sier hva som autentiserer kallet`);
  }
  return problems;
}
