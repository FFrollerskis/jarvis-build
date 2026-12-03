import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * WP-JX0 (K6): TESTBIBLIOTEK for aktiveringsvakten. Leser flagg-tilordninger fra de tre kildene som kan gi et flagg en STANDARDVERDI (compose, `service-env.mjs`, `.env.example`) og feller alt som ikke er AV.
 * Strengere enn ordren (`true`/`1`/`on`): en standardverdi må være tom, `off`, `false`, `0`, `no` eller `disabled`; `yes`, `enabled`, `enforce`, `ON`, `True` og alle andre verdier regnes som PÅ.
 * Ren tekstanalyse (ingen kjøring, ingen nettverk).
 */
export const OFF_VALUES: ReadonlySet<string> = new Set(["", "off", "false", "0", "no", "disabled"]);
export const isOffValue = (v: string): boolean => OFF_VALUES.has(v.trim().toLowerCase());

export interface Assignment {
  source: string;
  line: number;
  flag: string;
  value: string;
  form: string;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stripQuotes = (s: string): string => s.trim().replace(/^(["'])(.*)\1$/, "$2").trim();

/** docker-compose: `FLAG: "${FLAG:-default}"`, `FLAG: "literal"`, `- FLAG=literal`. Kommentarlinjer hoppes over (prosa). Ikke-nøkkelforekomster (kun i en interpolasjon) fanges også. */
export function composeAssignments(source: string, text: string, flags: Iterable<string>): Assignment[] {
  const out: Assignment[] = [];
  const lines = text.split("\n");
  for (const flag of flags) {
    const f = escapeRe(flag);
    const key = new RegExp(`^\\s*(?:-\\s*)?["']?${f}["']?\\s*[:=]\\s*(.*)$`);
    const interp = new RegExp(`\\$\\{${f}(?::?-|:?=)([^}]*)\\}`, "g");
    lines.forEach((raw, i) => {
      if (!raw.includes(flag) || /^\s*#/.test(raw)) return;
      const line = raw.replace(/\s+#.*$/, "");
      const m = key.exec(line);
      if (m !== null) {
        const value = (m[1] ?? "").trim();
        const hit = [...value.matchAll(interp)];
        if (hit.length > 0) for (const h of hit) out.push({ source, line: i + 1, flag, value: h[1] ?? "", form: "interpolasjon" });
        else if (!value.includes("${")) out.push({ source, line: i + 1, flag, value: stripQuotes(value), form: "bokstavelig verdi" });
        return;
      }
      for (const h of line.matchAll(interp)) out.push({ source, line: i + 1, flag, value: h[1] ?? "", form: "interpolasjon" });
    });
  }
  return out;
}

/** `.env.example`: linjer som BEGYNNER med tilordningen (også kommentert: fila kopieres til .env). Prosa som bare nevner flagget fanges ikke. */
export function envExampleAssignments(source: string, text: string, flags: Iterable<string>): Assignment[] {
  const out: Assignment[] = [];
  const lines = text.split("\n");
  for (const flag of flags) {
    const re = new RegExp(`^\\s*#?\\s*(?:export\\s+)?${escapeRe(flag)}\\s*=\\s*(.*)$`);
    lines.forEach((raw, i) => {
      if (!raw.includes(flag)) return;
      const m = re.exec(raw);
      if (m === null) return;
      const value = stripQuotes((m[1] ?? "").replace(/\s+#.*$/, ""));
      out.push({ source, line: i + 1, flag, value, form: /^\s*#/.test(raw) ? "kommentert eksempel" : "tilordning" });
    });
  }
  return out;
}

/** `service-env.mjs`: objekt-literaler (`FLAG: "value"`, `"FLAG": 'value'`) og JS-standardverdier (`FLAG ?? "value"`). Rene navnelister (`"FLAG",`) har ingen verdi og gir ingen tilordning. */
export function serviceEnvAssignments(source: string, text: string, flags: Iterable<string>): Assignment[] {
  const out: Assignment[] = [];
  const lines = text.split("\n");
  for (const flag of flags) {
    const f = escapeRe(flag);
    const obj = new RegExp(`["']?${f}["']?\\s*:\\s*(?:"([^"]*)"|'([^']*)'|(true|false|on|off|[0-9]+))`, "g");
    const dflt = new RegExp(`${f}["']?\\s*\\]?\\s*(?:\\?\\?|\\|\\|)\\s*(?:"([^"]*)"|'([^']*)'|(true|false|on|off|[0-9]+))`, "g");
    lines.forEach((raw, i) => {
      if (!raw.includes(flag) || /^\s*\/\//.test(raw)) return;
      for (const m of raw.matchAll(obj)) out.push({ source, line: i + 1, flag, value: m[1] ?? m[2] ?? m[3] ?? "", form: "objektverdi" });
      for (const m of raw.matchAll(dflt)) out.push({ source, line: i + 1, flag, value: m[1] ?? m[2] ?? m[3] ?? "", form: "standardverdi i kode" });
    });
  }
  return out;
}

export function onViolations(assignments: readonly Assignment[]): string[] {
  return assignments.filter((a) => !isOffValue(a.value)).map((a) => `${a.source}:${a.line}: ${a.flag} har standardverdien «${a.value}» (${a.form}); JX-flagg skal stå AV (tom, off, false, 0, no eller disabled)`);
}

export interface SourceFile {
  label: string;
  kind: "compose" | "service-env" | "env-example";
  text: string;
}

/** Alle kilder som kan gi et flagg en standardverdi: compose-filene under infra/, `infra/local/service-env.mjs` og `.env.example`. */
export function loadActivationSources(root: string): SourceFile[] {
  const out: SourceFile[] = [];
  const stack = [join(root, "infra")];
  while (stack.length > 0) {
    const d = stack.pop() as string;
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names.sort()) {
      const abs = join(d, n);
      if (statSync(abs).isDirectory()) stack.push(abs);
      else if (/^docker-compose.*\.ya?ml$/.test(n)) out.push({ label: relative(root, abs), kind: "compose", text: readFileSync(abs, "utf8") });
    }
  }
  const svc = join(root, "infra/local/service-env.mjs");
  if (existsSync(svc)) out.push({ label: "infra/local/service-env.mjs", kind: "service-env", text: readFileSync(svc, "utf8") });
  const envExample = join(root, ".env.example");
  if (existsSync(envExample)) out.push({ label: ".env.example", kind: "env-example", text: readFileSync(envExample, "utf8") });
  return out;
}

export function activationGuard(sources: readonly SourceFile[], flags: Iterable<string>): string[] {
  const list = [...flags];
  const all: Assignment[] = [];
  for (const s of sources) {
    if (s.kind === "compose") all.push(...composeAssignments(s.label, s.text, list));
    else if (s.kind === "env-example") all.push(...envExampleAssignments(s.label, s.text, list));
    else all.push(...serviceEnvAssignments(s.label, s.text, list));
  }
  return onViolations(all);
}
