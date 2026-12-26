import { execSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { requestDigest } from "@jarvis/contracts";
import { telegramClassDNotifier } from "@jarvis/tool-gateway";
import { createTelegramNotifier } from "../src/follow-up-push.ts";

/** Velformet UTF-16 (ingen ensomme surrogater); `String.prototype.isWellFormed` finnes ikke i prosjektets TS-lib. */
const isWellFormed = (text: string): boolean => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

/**
 * WP-HARD1 (T1b DA-1): UTF-16-kutt som kan lage et ensomt surrogat FØR teksten blir en `telegram.notify`/`tasks.delegate_background_task`-parameter (som digesten avviser med `request_digest_invalid:lone_surrogate` i `enforce`).
 * (1) `createTelegramNotifier` (oppfølgingspush) og `telegramClassDNotifier` (klasse D-varsling) mot en fake gateway: for HVER posisjon rundt grensen er meldingen velformet og gir en gyldig digest.
 * (2) Kildevakt: ingen `parameters: { … .slice(…) }` på tekst i produktkoden (de to stedene som er innebygd i `main.ts` og `chat-jobs.ts` kan ikke nås uten full oppstart; vakten pinner at de bruker `clipUtf16Safe`).
 */
const EMOJI = String.fromCodePoint(0x1f600);
const identity: IdentityContext = { person_id: "person-x", tenant_id: "tenant-x", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "api", auth_strength: "active" };
const digestOk = (message: string): boolean => {
  try { requestDigest({ tool_id: "telegram", action: "notify", parameters: { message }, tenant_id: "t", person_id: "p" }); return true; } catch { return false; }
};
const root = join(import.meta.dirname, "..", "..", "..");

describe("(1) oppfølgingspush og klasse D-varsling kutter aldri midt i et surrogatpar", () => {
  it("createTelegramNotifier: emoji ved HVER posisjon rundt 3900-grensen gir en velformet melding og en gyldig digest", async () => {
    let boundaryHits = 0;
    for (let k = 3890; k <= 3902; k += 1) {
      const sent: string[] = [];
      const notifier = createTelegramNotifier({ gateway: { execute: async (req) => { sent.push(String((req.parameters as { message?: string }).message)); return { ok: true, external_id: "e" } as never; } }, identity });
      await notifier.notify("x".repeat(k) + EMOJI + "y".repeat(50), { idempotency_key: `k-${k}` });
      const msg = sent[0]!;
      expect(isWellFormed(msg), `k=${k}`).toBe(true);
      expect(msg.length).toBeLessThanOrEqual(3900);
      expect(digestOk(msg), `k=${k}`).toBe(true);
      if (msg.length === 3899) boundaryHits += 1; // paret ville blitt delt: det tas ikke med
      if (k === 3898) expect(msg).toBe("x".repeat(3898) + EMOJI); // paret passer nøyaktig i 3 900 enheter
      if (k === 3899) expect(msg).toBe("x".repeat(3899));
    }
    expect(boundaryHits, "minst én posisjon delte paret ved grensen").toBe(1);
  });

  it("telegramClassDNotifier: samme egenskap for den klasse D-varselen", async () => {
    let boundaryHits = 0;
    for (let k = 3600; k <= 3900; k += 1) {
      const sent: string[] = [];
      const notifier = telegramClassDNotifier({
        execute: async (req) => { sent.push(String((req.parameters as { message?: string }).message)); return { ok: true, external_id: "e" } as never; },
        secrets: { get: async () => "v" }, identity
      });
      await notifier.notify({
        tenant_id: "tenant-x", person_id: "person-x", tool_id: "gen", action: "mutate", outcome: "executed", external_id: "ext", idempotency_key: "key-1",
        recovery: "x".repeat(k) + EMOJI + "y".repeat(80), at: "2026-12-01T00:00:00Z"
      });
      const msg = sent[0]!;
      expect(isWellFormed(msg), `k=${k}`).toBe(true);
      expect(msg.length).toBeLessThanOrEqual(3900);
      expect(digestOk(msg), `k=${k}`).toBe(true);
      if (msg.length === 3899) boundaryHits += 1;
    }
    expect(boundaryHits, "minst én posisjon traff paret ved grensen").toBeGreaterThanOrEqual(1);
  });
});

describe("(2) kildevakt: tekst som blir verktøyparameter kuttes aldri med rå .slice/.substring (bruk clipUtf16Safe)", () => {
  const FILES = ["apps/api/src/main.ts", "apps/api/src/finance-alert-notifier.ts", "apps/api/src/follow-up-push.ts", "apps/api/src/chat-jobs.ts", "modules/tool-gateway/src/class-d-pipeline.ts", "modules/situations/src/service.ts"];
  it("`parameters: { …slice(` finnes ikke i de kjente stedene, og de bruker clipUtf16Safe", () => {
    for (const file of FILES) {
      const text = readFileSync(join(root, file), "utf8");
      expect(/parameters: \{[^}\n]*\.(?:slice|substring|substr)\(/.test(text), `${file}: rå kutt i en parameter`).toBe(false);
      expect(/message: [^,}\n]*\.(?:slice|substring|substr)\(/.test(text), `${file}: rå kutt av en melding`).toBe(false);
      expect(text, file).toContain("clipUtf16Safe(");
    }
    const main = readFileSync(join(root, "apps/api/src/main.ts"), "utf8");
    // WP-MC9: finansavstemmingens varsel (main.ts sin notifier) bor i finance-alert-notifier.ts
    expect(readFileSync(join(root, "apps/api/src/finance-alert-notifier.ts"), "utf8")).toContain("message: clipUtf16Safe(text, 3900)");
    expect(main).toContain("prompt: clipUtf16Safe(prompt, 2000)");
    expect(readFileSync(join(root, "apps/api/src/chat-jobs.ts"), "utf8")).toContain("notify(clipUtf16Safe(text, 900))");
  });

  it("hele repoet: ingen `parameters: { … .slice(` på tekst i produktkode (apps/modules/packages src)", () => {
    const hits = execSync(String.raw`git grep -nE "parameters: \{[^}]*\.(slice|substring|substr)\(" -- 'apps/*/src/*.ts' 'modules/*/src/*.ts' 'modules/*/src/**/*.ts' 'packages/*/src/*.ts' || true`, { cwd: root, encoding: "utf8" }).trim();
    expect(hits, `rå kutt i en verktøyparameter:\n${hits}`).toBe("");
  });

  it("(review A, L1) steder der tekst kuttes i en ANNEN funksjon enn kallet: finance `renderAlert` (-> `telegram.notify`) og self-modification `last_error` (-> `safeNotify`) kutter med clipUtf16Safe, aldri rå .slice", () => {
    const fin = readFileSync(join(root, "modules/finance/src/reconciliation.ts"), "utf8");
    expect(fin, "finance: renderAlert bruker clipUtf16Safe").toContain("clipUtf16Safe([");
    expect(/\]\.join\("\\n"\)\.slice\(/.test(fin), "finance: rå kutt av renderAlert").toBe(false);
    expect(fin).toContain('Se finance.get_reconciliation_status."\n  ].join("\\n"), 3800)');
    const sm = readFileSync(join(root, "modules/self-modification/src/service.ts"), "utf8");
    expect(sm, "self-modification: last_error bruker clipUtf16Safe").toContain("clipUtf16Safe(view.last_error, 300)");
    expect(/last_error\.slice\(/.test(sm), "self-modification: rå kutt av last_error").toBe(false);
  });
});

/**
 * (3) AST-vakt (WP-HARD1 punkt 6): `.slice(`/`.substring(`/`.substr(` i `parameters`-uttrykket til et `.execute({ … })`-kall, UANSETT linjeskift, og via en lokal variabel (ett hopp: `const msg = text.slice(0, 900); … parameters: { message: msg }`,
 * også `parameters` som egen variabel). Linje-grep-vaktene over ser kun `parameters: { …slice(` på ÉN linje. Resten er PARTIAL (se runbook WPT1 §13): en tekst som kuttes i en ANNEN funksjon og sendes inn som argument
 * (`notify(text.slice(0, 900))`), og et `parameters`-uttrykk som er et funksjonskall, er utenfor syntaksvakten (de kjente stedene i `main.ts`/`chat-jobs.ts`/`follow-up-push.ts` er pinnet i (2)).
 * Matcher på kutt-NAVN (arrayer kuttes også med `.slice`): en treff som ikke er en tekstkutt må stå i `REVIEWED_CLIPS` med begrunnelse.
 */
const CLIP_NAMES = new Set(["slice", "substring", "substr"]);
interface Clip { file: string; line: number; text: string }
function clipsInExecuteParameters(file: string, source: string): Clip[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found = new Map<string, Clip>();
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const clipCalls = (node: ts.Node): ts.CallExpression[] => {
    const acc: ts.CallExpression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && CLIP_NAMES.has(n.expression.name.text)) acc.push(n);
      ts.forEachChild(n, visit);
    };
    visit(node);
    return acc;
  };
  const identifiers = (node: ts.Node): Set<string> => {
    const acc = new Set<string>();
    const visit = (n: ts.Node): void => { if (ts.isIdentifier(n)) acc.add(n.text); ts.forEachChild(n, visit); };
    visit(node);
    return acc;
  };
  const enclosingFunction = (node: ts.Node): ts.Node => {
    let p: ts.Node | undefined = node.parent;
    while (p !== undefined && !ts.isFunctionLike(p)) p = p.parent;
    return p ?? sf;
  };
  const record = (call: ts.CallExpression): void => {
    const clip: Clip = { file, line: lineOf(call), text: call.getText(sf).replace(/\s+/g, " ").slice(0, 80) };
    found.set(`${clip.file}:${clip.line}:${clip.text}`, clip);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "execute" && node.arguments[0] !== undefined && ts.isObjectLiteralExpression(node.arguments[0])) {
      for (const p of node.arguments[0].properties) {
        if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
        const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : "";
        if (name !== "parameters") continue;
        const init: ts.Node = ts.isPropertyAssignment(p) ? p.initializer : p.name;
        for (const call of clipCalls(init)) record(call);
        const wanted = identifiers(init);
        const declarations = (n: ts.Node): void => {
          if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && wanted.has(n.name.text) && n.initializer !== undefined) for (const call of clipCalls(n.initializer)) record(call);
          ts.forEachChild(n, declarations);
        };
        declarations(enclosingFunction(node));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...found.values()];
}

/** Gjennomgåtte treff som IKKE er tekstkutt som kan dele et surrogatpar. Nøkkel = fil + kuttets tekst. */
const REVIEWED_CLIPS: Array<{ file: string; text: string; why: string }> = [
  { file: "modules/incidents/src/producers/sentry.ts", text: 'subject.slice("issue-".length)', why: "kuttpunktet ligger rett etter et FAST ASCII-prefiks (`issue-`): aldri midt i et surrogatpar, og resten er en leverandør-id" }
];

describe("(3) AST-vakt: ingen rå kutt i en verktøyparameter, heller ikke over flere linjer eller via en lokal variabel", () => {
  const clips = (source: string): Clip[] => clipsInExecuteParameters("apps/api/src/zz-control.ts", source);

  it("positive kontroller: flerlinjet kutt, variabel-mellomledd (ett hopp), `parameters` som egen variabel, substring/substr og kjedet kall FELLES; clipUtf16Safe og kutt utenfor parameters felles IKKE", () => {
    expect(clips("await gw.execute({\n  identity, tool_id: \"telegram\", action: \"notify\",\n  parameters: {\n    message:\n      text.slice(0, 3900)\n  }\n});")).toHaveLength(1);
    expect(clips("const msg = text.slice(0, 900);\nawait gw.execute({ identity, tool_id: \"telegram\", action: \"notify\", parameters: { message: msg } });")).toHaveLength(1);
    expect(clips("function f(text: string) {\n  const parameters = { message: text.substring(0, 5) };\n  return gw.execute({ identity, tool_id: \"telegram\", action: \"notify\", parameters });\n}")).toHaveLength(1);
    expect(clips("await gw.execute({ identity, tool_id: \"a\", action: \"b\", parameters: { x: text.trim().substr(0, 10), y: other.slice(1) } });")).toHaveLength(2);
    expect(clips("await this.gateway?.execute({ identity, tool_id: \"a\", action: \"b\", parameters: { x: (await load()).slice(0, 3) } });")).toHaveLength(1);
    expect(clips("await gw.execute({ identity, tool_id: \"telegram\", action: \"notify\", parameters: { message: clipUtf16Safe(text, 3900) } });")).toHaveLength(0);
    expect(clips("const label = text.slice(0, 20); log(label);\nawait gw.execute({ identity, tool_id: \"a\", action: \"b\", parameters: { n: 1 } });")).toHaveLength(0);
    expect(clips("const msg = text.slice(0, 900);\nawait gw.execute({ identity, tool_id: \"a\", action: \"b\", parameters: { message: other } });")).toHaveLength(0);
    expect(clips("const msg = other.slice(0, 900);\nawait executor.execute(call, ctx);")).toHaveLength(0);
  });

  it("hele produktkoden (apps/modules/packages: src og scripts): kun de gjennomgåtte treffene finnes", () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", "dist", "test", "coverage", ".turbo"].includes(name)) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!name.endsWith(".ts") || name.endsWith(".d.ts")) continue;
        const text = readFileSync(path, "utf8");
        if (!text.includes(".execute(")) continue;
        for (const clip of clipsInExecuteParameters(relative(root, path).split("\\").join("/"), text)) hits.push(`${clip.file}|${clip.text}`);
      }
    };
    for (const group of ["apps", "modules", "packages"]) {
      for (const pkg of readdirSync(join(root, group))) {
        for (const sub of ["src", "scripts"]) {
          try { if (statSync(join(root, group, pkg, sub)).isDirectory()) walk(join(root, group, pkg, sub)); } catch { /* ingen slik mappe */ }
        }
      }
    }
    expect(hits.sort(), "rå kutt i en verktøyparameter (bruk clipUtf16Safe) - eller gjennomgå at det ikke er en tekstkutt og legg det i REVIEWED_CLIPS").toEqual(REVIEWED_CLIPS.map((r) => `${r.file}|${r.text}`).sort());
  });
});
