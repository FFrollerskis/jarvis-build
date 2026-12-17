import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { deviceProofBrowserSource } from "@jarvis/contracts";
import { declarationSources, inlineScripts, scanScript, type Atom } from "./support/html-sink-ast.ts";

/**
 * WP-SECFIX2 (W1, revisjon F8 LOW-1): STATISK VAKT mot ukodet HTML-innsetting i nettsidene.
 *
 * Sidene bærer enhetsnøkkelen og talebeviset. All innsetting som HTML (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, ...) må derfor være en konstant eller gå gjennom `escapeHtml`. Revisjonen fant tre innsettinger
 * som gikk utenom (tallfeltet `kr.progress_percent` i tekst OG `value="…"`, en rå reserveverdi `JOB_STATUS_NO[job.status] || job.status`, og et rått SVG-oppslag `CONNECTOR_BRAND_ICONS[c.id]` på en server-id). Ingen var utnyttbare i dag
 * (serveren begrenser verdiene), men siden bærer nøkkelen: denne vakten feller en NY slik innsetting, i stedet for at neste leser må se den.
 *
 * Vakten leser den ekte koden med TypeScript-parseren (`support/html-sink-ast.ts`, samme teknikk som `stepup-gate-ast.ts`): hver innsetting analyseres operand for operand. Bevist trygt er bokstavelige verdier, `escapeHtml(...)`, tallkonverteringer,
 * lokale variabler/funksjoner der HVER tilordning/`return` er trygg, og oppslag i bokstavelige tabeller. Alt annet må stå på den NAVNGITTE listen `PURE_CONSTANTS` under (rene konstanter/tall, med begrunnelse) eller koden må endres. Listen er i dag TOM.
 */
const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));

/** Funksjoner som HTML-escaper hele inndataen selv; et kall til dem regnes som trygt. Sjekkes strukturelt og med fiendtlig inndata lenger ned. */
const TRUSTED_RENDERERS = ["renderRich"] as const;

/** Tabellene revisjonen navngir: oppslag i dem med en nøkkel fra serveren skal bare gi EGNE oppføringer (`Object.hasOwn`), uavhengig av om verdien havner i HTML. */
const NAMED_TABLES = ["CONNECTOR_BRAND_ICONS", "CONNECTOR_BRAND_COLORS", "JOB_STATUS_NO", "ACTION_META"] as const;

interface PureConstant {
  readonly file: string;
  readonly scope: string;
  readonly atom: string;
  readonly why: string;
}
/** NAVNGITT liste over operander som er rene konstanter/tall men som skanneren ikke kan bevise strukturelt. TOM: hver innsetting i sidene er enten bokstavelig, `escapeHtml`-kodet eller en bevist konstant. */
const PURE_CONSTANTS: readonly PureConstant[] = [];

interface PageScript {
  readonly file: string;
  readonly text: string;
  readonly firstLine: number;
}

function pageScripts(): PageScript[] {
  const out: PageScript[] = [];
  for (const f of readdirSync(WEB_DIR).sort()) {
    const text = readFileSync(`${WEB_DIR}${f}`, "utf8");
    if (f.endsWith(".html")) for (const s of inlineScripts(text)) out.push({ file: `apps/web/${f}`, text: s.text, firstLine: s.firstLine });
    else if (f.endsWith(".js")) out.push({ file: `apps/web/${f}`, text, firstLine: 1 });
  }
  // Byggeren fra packages/contracts legges inn i hver side ved rendering: den er en del av det som kjører i nettleseren.
  out.push({ file: "packages/contracts (nettleserkilde)", text: deviceProofBrowserSource(), firstLine: 1 });
  return out;
}

const SCRIPTS = pageScripts();
const SCANS = SCRIPTS.map((s) => ({ script: s, scan: scanScript(s.file, s.text, { trustedRenderers: TRUSTED_RENDERERS }) }));

function where(file: string, firstLine: number, line: number): string {
  return `${file}:${firstLine + line - 1}`;
}

function describeAtom(file: string, firstLine: number, a: Atom): string {
  return `${where(file, firstLine, a.line)} [${a.scope}] ukodet innsetting «${a.text}» (${a.why})`;
}

function isListed(file: string, a: Atom): boolean {
  return PURE_CONSTANTS.some((p) => p.file === file && p.scope === a.scope && p.atom === a.text);
}

describe("W1: skanneren ser innsettingspunktene i de ekte sidene", () => {
  it("finner mange innsettinger i dashboard, chat og tale, og kun `innerHTML` brukes (aldri outerHTML/insertAdjacentHTML/document.write)", () => {
    const perFile = new Map<string, number>();
    for (const { script, scan } of SCANS) perFile.set(script.file, (perFile.get(script.file) ?? 0) + scan.sinks.length);
    expect(perFile.get("apps/web/dashboard.html") ?? 0).toBeGreaterThanOrEqual(25);
    expect(perFile.get("apps/web/index.html") ?? 0).toBeGreaterThanOrEqual(4);
    expect(perFile.get("apps/web/voice.html") ?? 0).toBeGreaterThanOrEqual(2);
    const kinds = new Set(SCANS.flatMap(({ scan }) => scan.sinks.map((s) => s.kind)));
    expect([...kinds]).toEqual(["innerHTML"]);
  });

  it("de delte skriptene (device-key.js og byggeren fra contracts) har ingen innsettingspunkter og ingen forbudte former", () => {
    for (const { script, scan } of SCANS) {
      if (script.file.endsWith("device-key.js") || script.file.startsWith("packages/contracts")) {
        expect(scan.sinks, script.file).toEqual([]);
      }
    }
  });
});

describe("W1: ingen HTML-innsetting av en ukodet verdi (statisk vakt over alle sider og delte skript)", () => {
  it("hver operand i hver innsetting er bokstavelig, `escapeHtml`-kodet eller bevist konstant (ellers står den på PURE_CONSTANTS)", () => {
    const violations: string[] = [];
    for (const { script, scan } of SCANS) {
      for (const sink of scan.sinks) {
        for (const a of sink.atoms) {
          if (!isListed(script.file, a)) violations.push(`${describeAtom(script.file, script.firstLine, a)}; innsetting ${sink.kind} på linje ${script.firstLine + sink.line - 1}`);
        }
      }
    }
    expect([...new Set(violations)]).toEqual([]);
  });

  it("den navngitte listen over rene konstanter er ikke foreldet og hver oppføring har en begrunnelse", () => {
    for (const p of PURE_CONSTANTS) {
      expect(p.why.length, `${p.file} ${p.atom}`).toBeGreaterThan(20);
      const live = SCANS.some(({ script, scan }) => script.file === p.file && scan.sinks.some((s) => s.atoms.some((a) => a.scope === p.scope && a.text === p.atom)));
      expect(live, `foreldet oppføring: ${p.file} [${p.scope}] ${p.atom}`).toBe(true);
    }
  });

  it("ingen eval, new Function, setTimeout/setInterval med streng eller document.write i noen side eller delt skript", () => {
    const found = SCANS.flatMap(({ script, scan }) => scan.forbidden.map((f) => `${where(script.file, script.firstLine, f.line)} ${f.what}`));
    expect(found).toEqual([]);
  });
});

describe("W1: oppslag i bokstavelige tabeller med en nøkkel fra serveren gir bare EGNE oppføringer (`Object.hasOwn`)", () => {
  const all = SCANS.flatMap(({ script, scan }) => scan.lookups.map((l) => ({ ...l, file: script.file, firstLine: script.firstLine })));

  it("oppslag som ender som HTML, og de fire tabellene revisjonen navngir, er vokta av Object.hasOwn i samme funksjon", () => {
    const required = all.filter((l) => l.inSink || (NAMED_TABLES as readonly string[]).includes(l.table));
    const unguarded = required.filter((l) => !l.guarded).map((l) => `${where(l.file, l.firstLine, l.line)} [${l.scope}] ${l.table}[${l.key}] uten Object.hasOwn(${l.table}, ${l.key})`);
    expect(unguarded).toEqual([]);
  });

  it("alle fire navngitte tabeller finnes fortsatt som oppslag (en omdøpt tabell gir ikke en stille, tom sjekk)", () => {
    for (const t of NAMED_TABLES) expect(all.some((l) => l.table === t), t).toBe(true);
  });
});

describe("W1: `escapeHtml` i hver side er faktisk effektiv (vakten stoler på navnet, så funksjonen må gjøre jobben)", () => {
  const hostile = `"><img src=x onerror='alert(1)'>&<script>`;
  for (const file of ["index.html", "dashboard.html", "voice.html"]) {
    it(`${file}: escapeHtml kodes &, <, >, " og ' (ingen rå metategn igjen), og tall/null/undefined blir tekst`, () => {
      const html = readFileSync(`${WEB_DIR}${file}`, "utf8");
      const block = inlineScripts(html).find((s) => /function escapeHtml\(/.test(s.text));
      expect(block, file).toBeDefined();
      const src = declarationSources((block as { text: string }).text, ["escapeHtml"]).join("\n");
      const escapeHtml = vm.runInNewContext(`${src}; escapeHtml`) as (v: unknown) => string;
      const out = escapeHtml(hostile);
      expect(out).not.toMatch(/["'<>]/);
      expect(out.replace(/&(?:amp|lt|gt|quot|#39|#96);/g, "")).not.toContain("&");
      // EKSAKT utdata: en tegntabell som mangler en nøkkel gir teksten «undefined» (ingen rå metategn), som kun en eksakt sammenligning fanger.
      expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
      if (file !== "index.html") expect(escapeHtml("`")).toBe("&#96;");
      expect(escapeHtml(42)).toBe("42");
      expect(escapeHtml(null)).toBe("null");
      expect(escapeHtml(undefined)).toBe("undefined");
    });
  }

  it("hver side som kaller escapeHtml definerer den nøyaktig én gang (en tilbakeført eller overskrevet definisjon ville gjort vakten blind)", () => {
    for (const { script, scan } of SCANS) {
      void scan;
      const calls = /\bescapeHtml\(/.test(script.text.replace(/function escapeHtml\(/g, ""));
      const defs = (script.text.match(/function escapeHtml\(/g) ?? []).length;
      if (calls) expect(defs, script.file).toBe(1);
      expect(/\bescapeHtml\s*=[^=>]/.test(script.text), `${script.file}: escapeHtml tilordnes på nytt`).toBe(false);
    }
  });
});

describe("W1: den betrodde markdown-rendereren `renderRich` (index.html) escaper hele inndataen FØRST", () => {
  const indexHtml = readFileSync(`${WEB_DIR}index.html`, "utf8");
  const block = inlineScripts(indexHtml).find((s) => /function renderRich\(/.test(s.text));

  it("strukturelt: første setning er `const esc = escapeHtml(<parameter>)`, og parameteren brukes ikke andre steder", () => {
    expect(block).toBeDefined();
    const sf = ts.createSourceFile("index.js", (block as { text: string }).text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const fn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "renderRich");
    expect(fn).toBeDefined();
    const param = fn?.parameters[0]?.name;
    expect(param && ts.isIdentifier(param)).toBe(true);
    const paramName = (param as ts.Identifier).text;
    const first = fn?.body?.statements[0];
    expect(first && ts.isVariableStatement(first)).toBe(true);
    const decl = (first as ts.VariableStatement).declarationList.declarations[0];
    const init = decl?.initializer;
    expect(init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "escapeHtml").toBe(true);
    const arg = (init as ts.CallExpression).arguments[0];
    expect(arg && ts.isIdentifier(arg) && arg.text === paramName).toBe(true);
    let uses = 0;
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && n.text === paramName && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) uses++;
      ts.forEachChild(n, visit);
    };
    if (fn?.body) visit(fn.body);
    expect(uses).toBe(1);
  });

  it("med fiendtlig inndata: kun kjente tagger, ingen egenskaper utenom lenkens href/target/rel, og aldri en lenke uten http(s)", () => {
    const names = ["escapeHtml", "inlineRich", "renderRich"];
    const src = declarationSources((block as { text: string }).text, names).join("\n");
    const renderRich = vm.runInNewContext(`${src}; renderRich`) as (t: string) => string;
    const allowedTags = new Set(["b", "em", "code", "a", "pre", "h3", "h4", "ul", "ol", "li", "table", "tr", "th", "td"]);
    const inputs = [
      "<img src=x onerror=alert(1)>",
      "<script>alert(1)</script>",
      "**<b onmouseover=x>fet</b>**",
      "[klikk](javascript:alert(1))",
      "[klikk](https://ok.example/a\"onmouseover=\"alert(1))",
      "[klikk](https://ok.example/<img src=x onerror=1>)",
      "| <img src=x onerror=1> | `<svg onload=1>` |\n| --- | --- |\n| a | _b_ |",
      "# <iframe src=javascript:alert(1)>",
      "- <details open ontoggle=alert(1)>\n1. <a href=\"javascript:alert(1)\">x</a>",
      "```\n<script>alert(1)</script>\n```",
      "\"'`<>&"
    ];
    for (const input of inputs) {
      const out = renderRich(input);
      for (const m of out.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g)) {
        const tag = (m[1] ?? "").toLowerCase();
        const attrs = (m[2] ?? "").trim();
        expect(allowedTags.has(tag), `${JSON.stringify(input)} -> <${tag}>`).toBe(true);
        if (tag === "a" && attrs !== "") expect(attrs, JSON.stringify(input)).toMatch(/^href="https?:\/\/[^"<>]*" target="_blank" rel="noopener noreferrer"$/);
        else expect(attrs, `${JSON.stringify(input)} -> <${tag} ${attrs}>`).toBe("");
      }
      // «javascript:» kan stå igjen som ren (kodet) tekst, men aldri som lenkemål.
      expect(out, JSON.stringify(input)).not.toMatch(/href\s*=\s*["']?\s*javascript:/i);
    }
    expect(renderRich("[ok](https://ok.example/x)")).toContain('<a href="https://ok.example/x" target="_blank" rel="noopener noreferrer">ok</a>');
  });
});

describe("W1: de tre innsettingene revisjonen fant kjører nå den EKTE koden (vm) og gir kodet utdata", () => {
  const attack = `"><img src=x onerror=alert(1)>`;

  function loadFrom(file: string, needle: RegExp, names: string[], globals: Record<string, unknown>): vm.Context {
    const html = readFileSync(`${WEB_DIR}${file}`, "utf8");
    const block = inlineScripts(html).find((s) => needle.test(s.text));
    expect(block, `${file}: fant ikke skriptet`).toBeDefined();
    const ctx = vm.createContext(globals);
    vm.runInContext(declarationSources((block as { text: string }).text, names).join("\n"), ctx);
    return ctx;
  }

  it("dashboard: nøkkelresultatets fremdrift (`kr.progress_percent`) kodes i teksten OG i value=\"…\" (et ikke-tall blir NaN, aldri markup)", () => {
    const goalsListEl = { innerHTML: "" };
    const ctx = loadFrom("dashboard.html", /function renderGoals\(/, ["escapeHtml", "renderGoals"], { goalsListEl });
    const goal = (progress: unknown) => [{ goal_id: "g1", title: "Mål", status: "in_progress", key_results: [{ key_result_id: "k1", title: "NR", progress_percent: progress }] }];
    vm.runInContext(`renderGoals(${JSON.stringify(goal(42))})`, ctx);
    expect(goalsListEl.innerHTML).toContain(" (42%)</label>");
    expect(goalsListEl.innerHTML).toContain('value="42"');
    vm.runInContext(`renderGoals(${JSON.stringify(goal(attack))})`, ctx);
    expect(goalsListEl.innerHTML).not.toContain("<img");
    expect(goalsListEl.innerHTML).not.toContain("onerror");
    expect(goalsListEl.innerHTML).toContain('value="NaN"');
    vm.runInContext(`renderGoals(${JSON.stringify(goal(null))})`, ctx);
    expect(goalsListEl.innerHTML).toContain('value="0"');
  });

  it("chat: en jobbstatus uten norsk etikett vises som kodet tekst (aldri rå), og `constructor`/`__proto__` gir ikke funksjonstekst", () => {
    const cards: Array<{ innerHTML: string; dataset: Record<string, string>; className: string }> = [];
    const noop = (): void => undefined;
    const ctx = loadFrom("index.html", /function renderJob\(/, ["escapeHtml", "JOB_STATUS_NO", "renderJob"], {
      log: { querySelector: () => null, appendChild: (c: { innerHTML: string; dataset: Record<string, string>; className: string }) => { cards.push(c); } },
      document: { createElement: () => ({ innerHTML: "", dataset: {}, className: "" }) },
      jobsShown: { t1: 1, t2: 1, t3: 1, t4: 1 }, markJobShown: noop, add: noop, setRich: noop, addMeta: noop, remember: noop, scrollDown: noop
    });
    const run = (job: Record<string, unknown>): string => {
      cards.length = 0;
      vm.runInContext(`renderJob(${JSON.stringify(job)})`, ctx);
      return cards[0]?.innerHTML ?? "";
    };
    expect(run({ task_id: "t1", title: "Rapport", status: "running" })).toContain('<span class="st">· kjører …</span>');
    expect(run({ task_id: "t2", title: "Rapport", status: "completed" })).toContain('<span class="st">· ferdig</span>');
    const hostile = run({ task_id: "t3", title: attack, status: attack });
    expect(hostile).not.toContain("<img");
    expect(hostile).toContain("&lt;img");
    for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const html = run({ task_id: "t4", title: "x", status: key });
      expect(html, key).toContain(`<span class="st">· ${key}</span>`);
      expect(html, key).not.toMatch(/function|native code|\[object/);
    }
  });

  it("dashboard: connector-ikonet slås opp kun for EGNE ids; `constructor`/`__proto__`/en angrepsstreng gir monogram-reserven, og et kjent merke gir sitt faste ikon og sin farge", () => {
    const ctx = loadFrom("dashboard.html", /function connectorIconHtml\(/, ["escapeHtml", "CONNECTOR_BRAND_COLORS", "CONNECTOR_BRAND_ICONS", "connectorFallbackColor", "connectorMonogram", "connectorIconHtml"], {});
    const icon = (c: Record<string, unknown>): string => vm.runInContext(`connectorIconHtml(${JSON.stringify(c)})`, ctx) as string;
    const known = icon({ id: "github", display_name: "GitHub" });
    expect(known).toContain("<svg");
    expect(known).toContain('data-bg="#24292f"');
    for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      const html = icon({ id, display_name: "Egen Tjeneste" });
      expect(html, id).toContain("<span>ET</span>");
      expect(html, id).not.toMatch(/function|native code|\[object|<svg/);
      expect(html, id).toMatch(/data-bg="hsl\(\d+, 55%, 40%\)"/);
    }
    const hostile = icon({ id: attack, display_name: "<script>alert(1)</script>" });
    expect(hostile).not.toContain("<img");
    expect(hostile).not.toContain("<script");
    expect(hostile).toContain("&lt;");
  });
});

describe("W1: positive kontroller: vakten FELLER hver omgåelse (og slipper trygge former)", () => {
  const flagged = (src: string): string[] => scanScript("sample.js", src, { trustedRenderers: ["renderRich"] }).sinks.flatMap((s) => s.atoms.map((a) => a.text));

  it.each([
    ["rå variabel fra data", "function f(d) { el.innerHTML = d.name; }", ["d.name"]],
    ["streng + data", "el.innerHTML = '<b>' + item.name + '</b>';", ["item.name"]],
    ["mal-literal", "el.innerHTML = `<b>${item.name}</b>`;", ["item.name"]],
    ["tallfelt i attributt (revisjonens kr.progress_percent)", "function f(kr) { el.innerHTML = '<input value=\"' + kr.progress_percent + '\">'; }", ["kr.progress_percent"]],
    ["rå reserveverdi (revisjonens job.status)", "const M = { a: 'x' }; function f(job) { el.innerHTML = '<i>' + (M[job.status] || job.status) + '</i>'; }", ["job.status"]],
    ["parameter i en hjelpefunksjon", "function row(v) { return '<td>' + v + '</td>'; } el.innerHTML = row(data.x);", ["v"]],
    ["html += i en løkke", "let html = ''; for (const r of rows) { html += '<li>' + r.name + '</li>'; } el.innerHTML = html;", ["r.name"]],
    ["map/join", "el.innerHTML = rows.map((r) => '<li>' + r.name + '</li>').join('');", ["r.name"]],
    ["map/join med blokk-kropp", "el.innerHTML = rows.map((r) => { const n = r.name; return '<li>' + n + '</li>'; }).join('');", ["r.name"]],
    ["+= på innerHTML", "el.innerHTML += x.text;", ["x.text"]],
    ["outerHTML", "el.outerHTML = x.text;", ["x.text"]],
    ["insertAdjacentHTML", "el.insertAdjacentHTML('beforeend', '<p>' + x.text + '</p>');", ["x.text"]],
    ["document.write", "document.write(x.text);", ["x.text"]],
    ["createContextualFragment", "range.createContextualFragment(x.text);", ["x.text"]],
    ["strengnøkkel el['innerHTML']", "el['innerHTML'] = x.text;", ["x.text"]],
    ["objektegenskap innerHTML", "Object.assign(el, { innerHTML: x.text });", ["x.text"]],
    ["srcdoc via setAttribute", "frame.setAttribute('srcdoc', x.text);", ["x.text"]],
    ["escapeHtml på feil operand", "el.innerHTML = '<a title=\"' + escapeHtml(a.t) + '\">' + a.body + '</a>';", ["a.body"]],
    ["kall til en ukjent funksjon", "el.innerHTML = '<b>' + format(x) + '</b>';", ["format(x)"]],
    ["lokal funksjon som returnerer data", "function label(o) { return o.label; } el.innerHTML = label(thing);", ["o.label"]],
    ["lokal let som tilordnes data", "let s = 'a'; s = data.v; el.innerHTML = s;", ["data.v"]],
    ["liste som ikke er en bokstavelig konstant", "const names = rows.map((r) => r.n); el.innerHTML = names.map((n) => '<i>' + n + '</i>').join('');", ["n"]],
    ["et mutert «register» regnes ikke som konstant tabell", "const reg = { a: 'x' }; reg[k] = data.v; el.innerHTML = reg[k];", ["reg[k]"]],
    ["await-verdi", "async function f() { el.innerHTML = await load(); }", ["await load()"]],
    ["join med variabelt skilletegn", "el.innerHTML = rows.map((r) => 'x').join(sep);", ["sep"]],
    ["rå verdi i et ternært uttrykk (grenene settes inn)", "el.innerHTML = ok ? data.a : 'x';", ["data.a"]],
    ["rå verdi etter ||", "el.innerHTML = (data.a || data.b);", ["data.a", "data.b"]],
    ["en betrodd renderer som IKKE er på listen", "el.innerHTML = renderOther(x.text);", ["renderOther(x.text)"]],
    ["destrukturert verdi", "const { a } = data; el.innerHTML = a;", ["a"]],
    // Fiksrunde 1 (F6): innlegging i en liste ETTER at den er opprettet.
    ["push i en tom liste, så join", "const parts = []; for (const i of data.items) parts.push('<li>' + i.name + '</li>'); el.innerHTML = parts.join('');", ["i.name"]],
    ["push i en hjelpefunksjon (forEach), så join", "function render(items) { const parts = []; items.forEach((i) => parts.push('<li>' + i.name + '</li>')); return parts.join(''); } el.innerHTML = render(data.items);", ["i.name"]],
    ["unshift i en liste", "const parts = ['<ul>']; parts.unshift(data.x); el.innerHTML = parts.join('');", ["data.x"]],
    ["push av en spredning", "const parts = []; parts.push(...rows); el.innerHTML = parts.join('');", ["rows"]],
    ["splice som setter inn", "const parts = ['a']; parts.splice(1, 0, data.x); el.innerHTML = parts.join('');", ["data.x"]],
    ["fill med en rå verdi", "const parts = ['a', 'b']; parts.fill(data.x); el.innerHTML = parts.join('');", ["data.x"]],
    ["indekstilordning liste[liste.length] = v", "const parts = []; parts[parts.length] = data.x; el.innerHTML = parts.join('');", ["data.x"]],
    ["indekstilordning liste[0] = v", "const parts = ['a']; parts[0] = '<i>' + data.x + '</i>'; el.innerHTML = parts.join('');", ["data.x"]],
    ["liste = liste.concat(rå)", "let parts = []; parts = parts.concat(['<li>' + data.x + '</li>']); el.innerHTML = parts.join('');", ["data.x"]],
    ["liste.concat(rå) direkte i innsettingen", "const parts = ['a']; el.innerHTML = parts.concat([data.x]).join('');", ["data.x"]],
    ["liste = [...liste, rå]", "let parts = []; parts = [...parts, data.x]; el.innerHTML = parts.join('');", ["data.x"]],
    // Logiske tilordninger.
    ["variabel ||= rå verdi", "let h = ''; h ||= data.x; el.innerHTML = h;", ["data.x"]],
    ["variabel ??= rå verdi", "let h = ''; h ??= data.x; el.innerHTML = h;", ["data.x"]],
    ["variabel &&= rå verdi", "let h = 'a'; h &&= data.x; el.innerHTML = h;", ["data.x"]],
    ["innerHTML ||= rå verdi", "el.innerHTML ||= data.x;", ["data.x"]],
    ["innerHTML ??= rå verdi", "el.innerHTML ??= data.x;", ["data.x"]],
    ["innerHTML &&= rå verdi", "el.innerHTML &&= data.x;", ["data.x"]],
    ["verdien av `s += rå` brukt som uttrykk", "let s = ''; el.innerHTML = (s += data.x);", ["data.x", "data.x"]],
    // Destrukturerende tilordning og løkke-tilordning.
    ["destrukturerende tilordning til variabelen som settes inn", "let h = ''; ({ h } = data); el.innerHTML = h;", ["{ h } = data"]],
    ["destrukturerende tilordning med nytt navn", "let h = ''; ({ v: h } = data); el.innerHTML = h;", ["{ v: h } = data"]],
    ["listedestrukturering til variabelen som settes inn", "let h = ''; [h] = data.list; el.innerHTML = h;", ["[h] = data.list"]],
    ["løkke-tilordning for (h of data.items)", "let h = ''; for (h of data.items) { } el.innerHTML = h;", ["data.items"]],
    ["løkke-tilordning for (h in data)", "let h = ''; for (h in data) { } el.innerHTML = h;", ["data"]],
    ["destrukturering rett inn i innerHTML", "({ v: el.innerHTML } = data);", ["data"]],
    ["listedestrukturering rett inn i innerHTML", "[el.innerHTML] = rows;", ["rows"]],
    ["destrukturering fra en bokstavelig kilde med rå verdi", "({ v: el.innerHTML } = { v: x.text });", ["x.text"]],
    ["destrukturering fra en const-kilde med rå verdi", "const src = { v: x.text }; ({ v: el.innerHTML } = src);", ["x.text"]],
    ["løkke-tilordning rett inn i innerHTML", "for (el.innerHTML of data.items) { }", ["data.items"]],
    // DOMParser og execCommand.
    ["DOMParser.parseFromString", "const doc = new DOMParser().parseFromString(data.x, 'text/html'); el.append(...doc.body.childNodes);", ["data.x"]],
    ["execCommand('insertHTML')", "document.execCommand('insertHTML', false, data.x);", ["data.x"]],
    ["execCommand med blandet store/små bokstaver", "document.execCommand('InsertHTML', false, data.x);", ["data.x"]],
    ["execCommand med en kommando som ikke lar seg avgjøre (konservativt)", "function f(cmd) { document.execCommand(cmd, false, data.x); }", ["data.x"]],
    // Skriving via en nøkkel som lar seg avgjøre statisk.
    ["const-nøkkel el[KEY]", "const KEY = 'innerHTML'; el[KEY] = data.x;", ["data.x"]],
    ["sammensatt nøkkel el['inner' + 'HTML']", "el['inner' + 'HTML'] = data.x;", ["data.x"]],
    ["const-sammensatt nøkkel", "const k = 'inner' + 'HTML'; el[k] = data.x;", ["data.x"]],
    ["malnøkkel", "const part = 'HTML'; el[`inner${part}`] = data.x;", ["data.x"]],
    ["betinget nøkkel (en av grenene er innerHTML)", "el[ok ? 'innerHTML' : 'title'] = data.x;", ["data.x"]],
    ["const-nøkkel til outerHTML med +=", "const KEY = 'outerHTML'; el[KEY] += data.x;", ["data.x"]],
    ["objektegenskap med strengnøkkel", "Object.assign(el, { 'innerHTML': data.x });", ["data.x"]],
    ["objektegenskap med beregnet const-nøkkel", "const KEY = 'innerHTML'; Object.assign(el, { [KEY]: data.x });", ["data.x"]],
    ["objektegenskap med sammensatt beregnet nøkkel", "Object.assign(el, { ['inner' + 'HTML']: data.x });", ["data.x"]],
    ["setAttribute med srcdoc som const", "const A = 'srcdoc'; frame.setAttribute(A, x.text);", ["x.text"]],
    ["setAttribute med srcdoc i andre bokstaver", "frame.setAttribute('SrcDoc', x.text);", ["x.text"]],
    ["objektegenskap som stenografi { innerHTML }", "const innerHTML = data.x; Object.assign(el, { innerHTML });", ["data.x"]],
    // Samme former som over, men der verdien først leses som tekst (listen blir tekst uten join; verdien av en logisk tilordning brukes som uttrykk) og der målet er en LISTE.
    ["liste.concat(rå) uten join (listen blir tekst)", "const parts = ['a']; el.innerHTML = parts.concat([data.x]);", ["data.x"]],
    ["liste.concat(rå verdi) uten join", "const parts = ['a']; el.innerHTML = parts.concat(data.x);", ["data.x"]],
    ["verdien av `s ||= rå` brukt som uttrykk", "let s = ''; el.innerHTML = (s ||= data.x);", ["data.x", "data.x"]],
    ["verdien av `s ??= rå` brukt som uttrykk", "let s = ''; el.innerHTML = (s ??= data.x);", ["data.x", "data.x"]],
    ["verdien av `s &&= rå` brukt som uttrykk", "let s = 'a'; el.innerHTML = (s &&= data.x);", ["data.x"]],
    ["destrukturerende tilordning til en LISTE som settes inn via join", "let parts = []; ({ parts } = data); el.innerHTML = parts.join('');", ["{ parts } = data"]],
    ["destrukturerende tilordning med standardverdi", "let h = ''; ({ v: h = 'z' } = data); el.innerHTML = h;", ["{ v: h = 'z' } = data"]],
    ["listedestrukturering med spredning", "let h = ''; [...h] = data.list; el.innerHTML = h;", ["[...h] = data.list"]],
    ["objektdestrukturering med rest", "let h = ''; ({ ...h } = data); el.innerHTML = h;", ["{ ...h } = data"]],
    ["destrukturering med standardverdi inn i innerHTML", "({ v: el.innerHTML = '' } = data);", ["data"]],
    ["listedestrukturering med spredning inn i innerHTML", "[...el.innerHTML] = rows;", ["rows"]],
    ["objektdestrukturering med rest inn i innerHTML", "({ ...el.innerHTML } = data);", ["data"]],
    ["betinget nøkkel der innerHTML står i den ANDRE grenen", "el[ok ? 'title' : 'innerHTML'] = data.x;", ["data.x"]]
  ])("%s", (_name, src, expected) => {
    expect(flagged(src as string)).toEqual(expected);
  });

  it.each([
    ["bokstavelig streng", "el.innerHTML = '<p class=\"empty\">Ingen data.</p>';"],
    ["tom streng", "el.innerHTML = '';"],
    ["escapeHtml", "el.innerHTML = '<b>' + escapeHtml(x.name) + '</b>';"],
    ["escapeHtml i en lokal const", "const n = escapeHtml(x.name); el.innerHTML = '<b>' + n + '</b>';"],
    ["escapeHtml i html +=", "let html = ''; for (const r of rows) { html += '<li>' + escapeHtml(r.name) + '</li>'; } el.innerHTML = html;"],
    ["map/join med escapeHtml", "el.innerHTML = rows.map((r) => '<li>' + escapeHtml(r.name) + '</li>').join('');"],
    ["map(escapeHtml)", "el.innerHTML = rows.map(escapeHtml).join(', ');"],
    ["Number(...)", "el.innerHTML = '<i>' + Number(x.n) + '</i>';"],
    ["escapeHtml(String(Number(...)))", "el.innerHTML = '<i>' + escapeHtml(String(Number(x.n))) + '</i>';"],
    ["Math.round", "el.innerHTML = '<i>' + Math.round(x.n / 2) + '%</i>';"],
    [".length", "el.innerHTML = '<i>' + x.items.length + '</i>';"],
    ["betingelsen styres av data, grenene er konstanter", "el.innerHTML = '<i>' + (x.ok ? 'ja' : 'nei') + '</i>';"],
    ["&& med data til venstre", "el.innerHTML = '<i>' + (x.name && 'navn') + '</i>';"],
    ["konstant liste i funksjonen", "function f() { const st = ['a', 'b']; el.innerHTML = st.map((s) => '<option>' + s + '</option>').join(''); }"],
    ["oppslag med bokstavelig nøkkel", "const T = { a: '<b>a</b>' }; el.innerHTML = T.a + T['a'];"],
    ["vokta oppslag i en bokstavelig tabell", "const T = { a: '<b>a</b>' }; function f(k) { el.innerHTML = Object.hasOwn(T, k) ? T[k] : ''; }"],
    ["hjelpefunksjon som kun returnerer trygt", "function pill(t) { return '<span>' + escapeHtml(t) + '</span>'; } el.innerHTML = pill(x.t);"],
    ["fast formatert tid", "el.innerHTML = '<i>' + new Date().toLocaleTimeString('nb-NO') + '</i>';"],
    ["betrodd renderer", "el.innerHTML = renderRich(x.text);"],
    ["textContent er ikke et innsettingspunkt", "el.textContent = x.name;"],
    ["et tall i tilordningen", "el.innerHTML = '<i>' + (a + 1) * 2 + '</i>';"],
    // Fiksrunde 1 (F6): de nye formene med TRYGGE verdier (kontroller mot falske positive).
    ["push/unshift av bokstavelige verdier", "const parts = []; parts.push('<li>a</li>'); parts.unshift('<ul>'); el.innerHTML = parts.join('');"],
    ["push av escapeHtml-kodede verdier i en løkke", "const parts = []; for (const r of rows) parts.push('<li>' + escapeHtml(r.name) + '</li>'); el.innerHTML = parts.join('');"],
    ["push av resultatet fra en trygg hjelpefunksjon", "function row(r) { return '<li>' + escapeHtml(r.name) + '</li>'; } const parts = []; for (const r of rows) parts.push(row(r)); el.innerHTML = parts.join('');"],
    ["liste = liste.concat(trygg)", "let parts = ['a']; parts = parts.concat(['<b>' + escapeHtml(x.t) + '</b>']); el.innerHTML = parts.join('');"],
    ["indekstilordning av en bokstavelig verdi", "const parts = []; parts[0] = '<b>a</b>'; el.innerHTML = parts.join('');"],
    ["splice som kun fjerner", "const parts = ['a', 'b']; parts.splice(0, 1); el.innerHTML = parts.join('');"],
    ["fill med en bokstavelig verdi", "const parts = ['a', 'b']; parts.fill('<hr>'); el.innerHTML = parts.join('');"],
    ["variabel ||= bokstavelig", "let h = ''; h ||= '<i>x</i>'; el.innerHTML = h;"],
    ["variabel ??= escapeHtml", "let h = ''; h ??= escapeHtml(x.t); el.innerHTML = h;"],
    ["innerHTML ||= bokstavelig", "el.innerHTML ||= '<i>x</i>';"],
    ["innerHTML ??= escapeHtml", "el.innerHTML ??= escapeHtml(x.t);"],
    ["en destrukturert variabel som IKKE settes inn", "let u = ''; ({ u } = data); el.innerHTML = '<b>x</b>'; el.title = u;"],
    ["en løkke-tilordning til en variabel som IKKE settes inn", "let k = ''; for (k in data) { } el.innerHTML = '<b>x</b>'; el.title = k;"],
    ["DOMParser med en bokstavelig streng", "const doc = new DOMParser().parseFromString('<p>a</p>', 'text/html');"],
    ["execCommand('copy')", "document.execCommand('copy');"],
    ["execCommand('insertText') setter inn ren tekst", "document.execCommand('insertText', false, data.x);"],
    ["en const-nøkkel som ikke er et innsettingspunkt (textContent)", "const TEXT = 'textContent'; el[TEXT] = data.x;"],
    ["en sammensatt nøkkel som ikke er et innsettingspunkt", "el['text' + 'Content'] = data.x;"],
    ["en const-nøkkel til innerHTML med en bokstavelig verdi", "const KEY = 'innerHTML'; el[KEY] = '<b>x</b>';"],
    ["en beregnet objektnøkkel som ikke er et innsettingspunkt", "const KEY = 'title'; Object.assign(el, { [KEY]: data.x });"],
    ["løkke-tilordning av bokstavelige verdier rett inn i innerHTML", "for (el.innerHTML of ['<b>a</b>', '<i>b</i>']) { }"],
    ["setAttribute med en annen const-nøkkel", "const A = 'title'; frame.setAttribute(A, x.text);"],
    ["splice som fjerner et variabelt antall (kun innsatte verdier regnes)", "const parts = ['a', 'b']; parts.splice(0, data.n); el.innerHTML = parts.join('');"],
    ["push i en ANNEN liste enn den som settes inn", "const other = []; other.push(data.x); const parts = ['a']; el.innerHTML = parts.join('');"],
    ["indekstilordning i en ANNEN liste enn den som settes inn", "const other = []; other[0] = data.x; const parts = ['a']; el.innerHTML = parts.join('');"],
    ["løkke-tilordning til en ANNEN variabel enn den som settes inn", "let h = '<i>x</i>'; let k = ''; for (k in data) { } el.innerHTML = h; el.title = k;"],
    ["destrukturerende tilordning til en ANNEN variabel enn den som settes inn", "let h = '<i>x</i>'; let u = ''; ({ u } = data); el.innerHTML = h; el.title = u;"],
    ["objektegenskap som stenografi med en trygg verdi", "const innerHTML = '<b>x</b>'; Object.assign(el, { innerHTML });"],
    ["verdien av `s ||= bokstavelig` brukt som uttrykk", "let s = ''; el.innerHTML = (s ||= '<i>x</i>');"],
    ["liste.concat(trygg) uten join", "const parts = ['a']; el.innerHTML = parts.concat([escapeHtml(x.t)]);"],
    ["setAttribute med srcdoc og en bokstavelig verdi", "frame.setAttribute('srcdoc', '<p>a</p>');"]
  ])("%s slippes gjennom", (_name, src) => {
    expect(flagged(src as string)).toEqual([]);
  });

  it("hver av de nye formene gir riktig innsettingstype (kind), og ikke-innsettinger gir ingen", () => {
    const kinds = (src: string): string[] => scanScript("sample.js", src, { trustedRenderers: ["renderRich"] }).sinks.map((s) => s.kind);
    expect(kinds("el['innerHTML'] = x;")).toEqual(["innerHTML"]);
    expect(kinds("const K = 'outerHTML'; el[K] = x;")).toEqual(["outerHTML"]);
    expect(kinds("el['src' + 'doc'] = x;")).toEqual(["srcdoc"]);
    expect(kinds("el.innerHTML ||= x; el.innerHTML ??= x; el.innerHTML &&= x;")).toEqual(["innerHTML", "innerHTML", "innerHTML"]);
    expect(kinds("new DOMParser().parseFromString(x, 'text/html');")).toEqual(["parseFromString"]);
    expect(kinds("document.execCommand('insertHTML', false, x);")).toEqual(["execCommand"]);
    expect(kinds("document.execCommand(cmd, false, x);")).toEqual(["execCommand"]);
    expect(kinds("document.execCommand('copy'); document.execCommand('insertText', false, x);")).toEqual([]);
    expect(kinds("({ v: el.srcdoc } = d);")).toEqual(["srcdoc"]);
    expect(kinds("[el.innerHTML, el.outerHTML] = rows;")).toEqual(["innerHTML", "outerHTML"]);
    expect(kinds("for (el.innerHTML of rows) { }")).toEqual(["innerHTML"]);
    expect(kinds("Object.assign(el, { ['inner' + 'HTML']: x });")).toEqual(["innerHTML"]);
    expect(kinds("const innerHTML = x; Object.assign(el, { innerHTML });")).toEqual(["innerHTML"]);
    expect(kinds("frame.setAttribute('SRCDOC', x);")).toEqual(["srcdoc"]);
    expect(kinds("el[name] = x; el.title = y; el['text' + 'Content'] = z;")).toEqual([]);
  });

  it("KJENTE GRENSER (dokumentert i skannerens hode, vakten er en snubletråd og ikke et bevis): former uten statisk svar ses ikke, og hodet sier det", () => {
    // Skriving via en nøkkel som først er kjent ved kjøring, `Reflect.set`, indirekte eval, et dynamisk script-element og en `javascript:`-lenke. Ses IKKE av skanneren; CSP (script-src med nonce) stopper de som kjører skript.
    const notSeen = [
      "function f(name, v) { el[name] = v; }",
      "let key = 'inner'; key += 'HTML'; el[key] = data.x;",
      "Reflect.set(el, 'innerHTML', data.x);",
      "Object.defineProperty(el, 'innerHTML', { value: data.x });",
      "(0, eval)(data.x);",
      "window['ev' + 'al'](data.x);",
      "const s = document.createElement('script'); s.textContent = data.x; document.head.appendChild(s);",
      "const a = document.createElement('a'); a.href = data.url; document.body.appendChild(a);"
    ];
    for (const src of notSeen) {
      const scan = scanScript("sample.js", src);
      expect(scan.sinks.flatMap((s) => s.atoms), src).toEqual([]);
      expect(scan.forbidden, src).toEqual([]);
    }
    const header = readFileSync(fileURLToPath(new URL("./support/html-sink-ast.ts", import.meta.url)), "utf8");
    for (const word of ["KJENTE GRENSER", "Reflect.set", "indirekte `eval`", "script-elementer", "javascript:", "snubletråd"]) expect(header, word).toContain(word);
  });

  it("forbudte former felles: eval, new Function og setTimeout med streng", () => {
    const forbidden = (src: string) => scanScript("sample.js", src).forbidden.map((f) => f.what);
    expect(forbidden("eval(x);")).toEqual(["eval(...)"]);
    expect(forbidden("new Function('return 1');")).toEqual(["new Function(...)"]);
    expect(forbidden("setTimeout('doIt()', 10);")).toEqual(["setTimeout(<ikke en funksjon>)"]);
    expect(forbidden("setTimeout(() => go(), 10); setInterval(tick, 5);")).toEqual([]);
  });

  it("oppslag: en tabell uten Object.hasOwn feller (`T[k] || k`), en vokta slipper, og et register som skrives til er ikke en tabell", () => {
    const lookups = (src: string) => scanScript("sample.js", src).lookups.map((l) => `${l.table}[${l.key}] guarded=${l.guarded} inSink=${l.inSink}`);
    expect(lookups("const T = { a: 'x' }; function f(k) { el.innerHTML = '<i>' + (T[k] || '?') + '</i>'; }")).toEqual(["T[k] guarded=false inSink=true"]);
    expect(lookups("const T = { a: 'x' }; function f(k) { return Object.hasOwn(T, k) ? T[k] : '?'; }")).toEqual(["T[k] guarded=true inSink=false"]);
    expect(lookups("const T = { a: 'x' }; function f(k, j) { return Object.hasOwn(T, j) ? T[k] : '?'; }")).toEqual(["T[k] guarded=false inSink=false"]);
    expect(lookups("const reg = { a: 'x' }; reg[k] = 1; function f(k) { return reg[k]; }")).toEqual([]);
    expect(lookups("const reg = {}; function f(k) { return reg[k]; }")).toEqual([]);
  });

  it("declarationSources kaster når en omdøpt/fjernet funksjon ikke finnes (ingen stille, tom test)", () => {
    expect(() => declarationSources("function a() {}", ["a", "b"])).toThrow(/mangler b/);
    expect(declarationSources("const X = 1; function a() {} let y = 2;", ["a", "X"])).toEqual(["const X = 1;", "function a() {}"]);
  });
});
