import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/sink-guard.ts";

/**
 * WP-MC13a K3: STRUKTURVAKT. Regelmotoren og lagrings-/varselkoden skal aldri kunne nå en modell, en LLM eller en embedding, og det skal ikke finnes noen vei til å slette, omskrive eller undertrykke en hendelse eller et varsel utenom den vaktede
 * `acknowledge`/`resolve`-overgangen. Vakten er en snubletråd for review, ikke et bevis for alle fremtidige veier: den FELLER ved et nytt import og ved en ny skriving, slik at en endring må gjøres bevisst (flytt raden i listene under og forklar den).
 *  1. importgrafen (transitivt gjennom relative import) holder seg innenfor en lukket liste, og ingen sti/pakke nevner modellgateway, LLM, embedding eller leverandørkode;
 *  2. regelmotoren og flomreglene er RENE (ingen klokke, tilfeldighet, I/O, async);
 *  3. SQL: ingen DELETE/TRUNCATE/DROP/ALTER, ingen skriving til `security_events` utenom ÉN INSERT, og hver `UPDATE security_alerts` er en av de fem forventede med pinnede kolonner (tilstand kun endret av acknowledge og resolve);
 *  4. ingen omgåelse (`jarvis.erasure_in_progress`, `session_replication_role`, `DISABLE TRIGGER`).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DIR = join(ROOT, "modules/core/src/security-events");
const CONTRACT = join(ROOT, "packages/contracts/src/security-event.ts");

const IMPORT = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\sfrom\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|\brequire\(\s*["']([^"']+)["']\s*\)/g;
const code = (file: string): string => stripComments(readFileSync(file, "utf8"));
function specifiers(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(IMPORT)) out.add((m[1] ?? m[2] ?? m[3]) as string);
  return [...out].sort();
}
const sourceFiles = (): string[] => readdirSync(DIR).filter((f) => f.endsWith(".ts")).sort();

/** PINNET: nøyaktig importene per fil. Et nytt import feller testen og må føres hit bevisst. */
const PINNED_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  "alert-sink.ts": ["@jarvis/contracts"],
  "alerts.ts": ["./rules.ts", "./store.ts", "@jarvis/contracts", "pg"],
  "channel.ts": ["./alert-sink.ts", "@jarvis/contracts"],
  "flood.ts": ["@jarvis/contracts", "node:crypto"],
  "rate-limit.ts": ["@jarvis/contracts", "node:crypto"],
  "recorder.ts": ["../db/pool.ts", "../services/tenant-catalog.ts", "./alert-sink.ts", "./alerts.ts", "./flood.ts", "./rules.ts", "./store.ts", "@jarvis/contracts", "node:crypto", "pg"],
  "rules.ts": ["@jarvis/contracts"],
  "store.ts": ["../services/secret-scan-structured.ts", "../services/secret-scan.ts", "@jarvis/contracts", "pg"]
};
/** Barrelen har ingen egne importer utover re-eksporter av filene over. */
const BARREL = "index.ts";

/** Bare pakker hele grafen (transitivt) har lov til å nå. */
const ALLOWED_BARE: ReadonlySet<string> = new Set(["@jarvis/contracts", "pg", "node:crypto", "zod"]);
const FORBIDDEN = /model-gateway|model_gateway|modelgateway|embedding|\bllm\b|openai|anthropic|ollama|provider-adapters|langfuse|@jarvis\/(memory|knowledge|tasks|tool-gateway|comms|executive|situations|expertise|context|self-modification|incidents|watchdog|policy)|node:(fs|net|http|https|child_process|dns|worker_threads|tls|dgram)|undici|node-fetch|axios/i;

function closure(entry: string): { files: Set<string>; bare: Set<string>; all: Set<string> } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const all = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of specifiers(code(file))) {
      all.add(spec);
      if (spec.startsWith(".")) {
        const next = resolve(dirname(file), spec);
        if (existsSync(next)) queue.push(next);
      } else {
        bare.add(spec);
      }
    }
  }
  return { files, bare, all };
}

describe("1: importgrafen (K3: aldri modell, LLM eller embedding)", () => {
  it("hver fil i security-events er kjent: ingen ny fil uten at importene er pinnet her", () => {
    expect(sourceFiles().filter((f) => f !== BARREL && !(f in PINNED_IMPORTS)), "en ny fil i security-events: pinn importene i PINNED_IMPORTS").toEqual([]);
  });

  it("importene per fil er NØYAKTIG de pinnede (et nytt import feller testen)", () => {
    for (const file of sourceFiles()) {
      if (file === BARREL) continue;
      const pinned = PINNED_IMPORTS[file];
      if (pinned === undefined) continue; // dekket av testen over
      expect(specifiers(code(join(DIR, file))), file).toEqual([...pinned].sort());
    }
  });

  it("barrelen eksporterer bare filene i mappen (ingen import utenfor mappen)", () => {
    const spec = specifiers(code(join(DIR, BARREL)));
    expect(spec.filter((s) => !s.startsWith("./"))).toEqual([]);
    for (const s of spec) expect(sourceFiles(), s).toContain(s.slice(2));
  });

  it("den TRANSITIVE importgrafen fra hver fil (gjennom relative import, også ../services og ../db) når kun @jarvis/contracts, pg og node:crypto", () => {
    for (const file of [...sourceFiles().map((f) => join(DIR, f)), CONTRACT]) {
      const { bare, files } = closure(file);
      const extra = [...bare].filter((b) => !ALLOWED_BARE.has(b));
      expect(extra, `${file}: nye pakker i importgrafen`).toEqual([]);
      expect(files.size).toBeGreaterThanOrEqual(1);
    }
  });

  it("ingen sti eller pakke i grafen nevner modellgateway, LLM, embedding, leverandørkode, filsystem, nettverk eller underprosess", () => {
    for (const file of [...sourceFiles().map((f) => join(DIR, f)), CONTRACT]) {
      const { all } = closure(file);
      expect([...all].filter((s) => FORBIDDEN.test(s)), file).toEqual([]);
    }
  });

  it("selve forbudsmønsteret er virksomt (kontroll: det fanger de navnene det skal)", () => {
    for (const bad of ["@jarvis/model-gateway", "../../model-gateway/src/router.ts", "openai", "@anthropic-ai/sdk", "./embedding-client.ts", "@jarvis/tool-gateway", "node:fs", "node:child_process", "ollama", "@jarvis/memory", "undici"]) {
      expect(FORBIDDEN.test(bad), bad).toBe(true);
    }
    for (const ok of ["@jarvis/contracts", "pg", "node:crypto", "./rules.ts", "../db/pool.ts", "zod"]) expect(FORBIDDEN.test(ok), ok).toBe(false);
  });

  it("kontrakten (`security-event.ts`) importerer kun zod", () => {
    expect(specifiers(code(CONTRACT))).toEqual(["zod"]);
  });
});

describe("2: regelmotoren og flomreglene er rene (ingen klokke, tilfeldighet, I/O, async)", () => {
  const IMPURE: Array<[string, RegExp]> = [
    ["Date.now", /\bDate\.now\s*\(/],
    ["new Date()", /\bnew Date\(\s*\)/],
    ["Math.random", /\bMath\.random\s*\(/],
    ["randomUUID", /\brandomUUID\b/],
    ["process", /\bprocess\b/],
    ["async", /\basync\b/],
    ["await", /\bawait\b/],
    ["Promise", /\bPromise\b/],
    ["setTimeout/setInterval", /\bset(?:Timeout|Interval|Immediate)\b/],
    ["fetch", /\bfetch\s*\(/],
    ["console", /\bconsole\./],
    ["pg", /\bpg\b/]
  ];
  for (const file of ["rules.ts", "flood.ts"]) {
    it(`${file}: ingen av de urene konstruksjonene finnes i koden (kommentarer ikke medregnet)`, () => {
      const text = code(join(DIR, file));
      for (const [name, re] of IMPURE) {
        // `pg`/`node:crypto` i flood.ts er et import for sha256 (rent): `pg` skal ikke finnes i noen av dem
        expect(re.test(text.replace(/"[^"\n]*"/g, '""')), `${file}: ${name}`).toBe(false);
      }
    });
  }
  it("rules.ts importerer KUN @jarvis/contracts; flood.ts kun contracts og node:crypto (sha256 av en fast streng)", () => {
    expect(specifiers(code(join(DIR, "rules.ts")))).toEqual(["@jarvis/contracts"]);
    expect(specifiers(code(join(DIR, "flood.ts")))).toEqual(["@jarvis/contracts", "node:crypto"]);
  });
});

describe("3: skrivevakten - ingen vei til å slette, omskrive eller undertrykke en hendelse eller et varsel", () => {
  const sql = (file: string): string => code(join(DIR, file));
  const all = (): string => sourceFiles().map((f) => sql(f)).join("\n");

  it("ingen DELETE, TRUNCATE, DROP, ALTER eller CREATE i noen av filene", () => {
    // GRANT/REVOKE er store bokstaver i SQL (og «device.revoke» er en hendelseshandling, ikke SQL): kun SQL-formen `GRANT <rettigheter> ON`/`REVOKE <rettigheter> ON` leses som setning.
    for (const re of [/\bDELETE\s+FROM\b/i, /\bTRUNCATE\b/i, /\bDROP\s+(TABLE|TRIGGER|INDEX|CONSTRAINT|FUNCTION|POLICY)\b/i, /\bALTER\s+(TABLE|FUNCTION|ROLE)\b/i, /\bCREATE\s+(TABLE|TRIGGER|FUNCTION|POLICY)\b/i, /\bGRANT\s+[A-Z][A-Z, ]*\sON\b/, /\bREVOKE\s+[A-Z][A-Z, ]*\sON\b/]) {
      expect(re.test(all()), String(re)).toBe(false);
    }
  });

  it("ingen omgåelse: ingen erasure-bryter, ingen session_replication_role, ingen DISABLE TRIGGER, ingen SET ROLE", () => {
    for (const re of [/erasure_in_progress/i, /session_replication_role/i, /DISABLE\s+TRIGGER/i, /\bSET\s+ROLE\b/i, /\bSET\s+SESSION\s+AUTHORIZATION\b/i, /ENABLE\s+REPLICA/i]) {
      expect(re.test(all()), String(re)).toBe(false);
    }
  });

  it("`security_events` skrives KUN ved INSERT, i store.ts, nøyaktig én gang; aldri UPDATE", () => {
    for (const file of sourceFiles()) {
      const inserts = [...sql(file).matchAll(/INSERT\s+INTO\s+security_events\b/gi)].length;
      expect(inserts, file).toBe(file === "store.ts" ? 1 : 0);
      expect(/UPDATE\s+security_events\b/i.test(sql(file)), file).toBe(false);
    }
  });

  it("`security_alerts` får nøyaktig én INSERT (alerts.ts) og nøyaktig fem UPDATE-setninger med PINNEDE kolonner", () => {
    for (const file of sourceFiles()) {
      const text = sql(file);
      const inserts = [...text.matchAll(/INSERT\s+INTO\s+security_alerts\b/gi)].length;
      const updates = [...text.matchAll(/UPDATE\s+security_alerts\s+SET\s+([\s\S]*?)\s+WHERE\b/gi)];
      if (file !== "alerts.ts") {
        expect(inserts, file).toBe(0);
        expect(updates, file).toHaveLength(0);
        continue;
      }
      expect(inserts).toBe(1);
      const sets = updates.map((u) => [...(u[1] as string).matchAll(/\b([a-z_]+)\s*=/g)].map((m) => m[1] as string).join(","));
      expect(sets).toEqual([
        "severity,event_count,window_end,minimum_response", // upsert: kun OPP (databasetriggeren avviser alt annet)
        "state,acknowledged_at,acknowledged_by_kind,acknowledged_by_ref,acknowledged_reason", // acknowledge
        "state,resolved_at,resolved_by_kind,resolved_by_ref,resolved_reason", // resolve
        "notified_at,notify_attempts,notify_last_attempt_at,notify_last_error", // levert
        "notify_attempts,notify_last_attempt_at,notify_last_error" // feilet
      ]);
    }
  });

  it("tilstanden endres KUN av acknowledge (open -> acknowledged) og resolve (acknowledged -> resolved), med riktig forutsetning i WHERE", () => {
    const text = sql("alerts.ts");
    const statements = [...text.matchAll(/UPDATE\s+security_alerts\s+SET\s+([\s\S]*?)(?:RETURNING|`)/gi)].map((m) => (m[0] as string).replace(/\s+/g, " "));
    const stateSetters = statements.filter((s) => /\bstate\s*=\s*'/.test(s.split("WHERE")[0] as string));
    expect(stateSetters).toHaveLength(2);
    const [ack, res] = stateSetters as [string, string];
    expect(ack).toMatch(/SET state = 'acknowledged'/);
    expect(ack).toMatch(/WHERE tenant_id = \$1 AND alert_id = \$2 AND state = 'open'/);
    expect(res).toMatch(/SET state = 'resolved'/);
    expect(res).toMatch(/WHERE tenant_id = \$1 AND alert_id = \$2 AND state = 'acknowledged'/);
    // den eneste andre tilstandsreferansen i en UPDATE er et filter, aldri en tilordning
    expect(statements.filter((s) => !stateSetters.includes(s)).every((s) => !/\bstate\s*=\s*'[a-z]+'\s*,/.test((s.split("WHERE")[0] as string)))).toBe(true);
  });

  it("alle UPDATE-setningene er avgrenset til én tenant og ett varsel (WHERE tenant_id og alert_id), aldri en bred UPDATE", () => {
    const text = sql("alerts.ts");
    for (const m of text.matchAll(/UPDATE\s+security_alerts\s+SET[\s\S]*?(?:RETURNING|`)/gi)) {
      const stmt = (m[0] as string).replace(/\s+/g, " ");
      expect(stmt, stmt.slice(0, 60)).toMatch(/WHERE tenant_id = \$1 AND alert_id = \$2/);
    }
  });

  it("ingen modul utenfor security-events skriver til tabellene (kun denne mappen eier skrivingene)", () => {
    const roots = ["apps", "modules", "packages"];
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (name.name === "node_modules" || name.name === "dist") continue;
        const full = join(dir, name.name);
        if (name.isDirectory()) walk(full);
        else if (name.name.endsWith(".ts") && full.includes(`${join("src")}`) && !full.startsWith(DIR)) {
          const text = stripComments(readFileSync(full, "utf8"));
          if (/(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+security_(events|alerts)\b/i.test(text)) offenders.push(full.slice(ROOT.length + 1));
        }
      }
    };
    for (const r of roots) for (const pkg of readdirSync(join(ROOT, r))) if (existsSync(join(ROOT, r, pkg, "src"))) walk(join(ROOT, r, pkg, "src"));
    expect(offenders, "kun modules/core/src/security-events skal skrive til security_events/security_alerts (produsentene går via recorderen)").toEqual([]);
  });
});

describe("4: ingen nettverk eller prosess i kjernen (kanalen er en port; leverandørkallet ligger utenfor)", () => {
  it("ingen fetch, HTTP, socket, filsystem eller underprosess i noen fil", () => {
    const text = sourceFiles().map((f) => code(join(DIR, f))).join("\n");
    for (const re of [/\bfetch\s*\(/, /\bguardedFetch\b/, /\bXMLHttpRequest\b/, /\brequire\s*\(/, /\bchild_process\b/, /\bspawn\s*\(/, /\bexecFile?\s*\(/, /\breadFile(Sync)?\s*\(/, /\bwriteFile(Sync)?\s*\(/, /\bprocess\.env\b/]) {
      expect(re.test(text), String(re)).toBe(false);
    }
  });
});
