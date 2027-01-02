import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX4 VAKTTEST (ren kildeanalyse, ingen database): `config/security/kill-switch-routes.json` er den eneste fortegnelsen over hvilke skrive-ruter og planlagte kjøringer som finnes i api-prosessen, med eksakt én klasse hver
 * (effect | config | stop | read | guarded | inbound | exempt). Testen går gjennom ALLE rute-literaler i de berørte filene og feller når
 *   - en skrive-rute finnes i koden men mangler i registeret (eller omvendt: stale oppføring),
 *   - en klasse er ugyldig, mangler begrunnelse (`why`), `guarded` mangler `enforced_by`, eller en effekt-jobb mangler `gate: underBrake`,
 *   - en planlagt kjøring (DailyScheduler/setInterval/setTimeout/startXxx) finnes uten registeroppføring,
 *   - bremsen ikke er koblet inn (ApiDeps.emergencyBrake i main.ts, `routeBrake` i resolveFromGrant og i den grant-løse dev-ruten, markøren i `json()`, `underBrake` rundt HVER effekt-jobb).
 * Delene om kobling er RØDE mot koden før fiksen (rød-først, BUILDER_COMMON §7); registerdelene er grønne.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
/** Fjerner hele kommentarlinjer (`//`, `/*`, ` *`), slik at omtale i kommentarer aldri teller som kode. */
const code = (rel: string): string => read(rel).split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");

/** Alle bindinger av `name` i filen: en import som `import:<modul>` (`:<eksportnavn>` ved omdøping), ellers nodetypen (variabel, parameter, destrukturering, funksjon, klasse). Et annet enn det forventede er en skygge. */
function bindingsOf(rel: string, name: string): string[] {
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    const named = (node as { name?: ts.Node }).name;
    if (named !== undefined && ts.isIdentifier(named) && named.text === name) {
      if (ts.isImportSpecifier(node)) out.push(`import:${(node.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text}${node.propertyName === undefined ? "" : `:${node.propertyName.getText(sf)}`}`);
      else if (ts.isBindingElement(node) && ts.isVariableDeclaration(node.parent.parent)) { const init = node.parent.parent.initializer; out.push(`BindingElement:${init !== undefined && ts.isCallExpression(init) ? init.expression.getText(sf) : "?"}`); }
      else if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)
        || ts.isImportClause(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) out.push(ts.SyntaxKind[node.kind] as string);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Én .dockerignore-regel som regulært uttrykk (forenklet nok for denne filen): `**` = alt (`**` + skråstrek = null eller flere mapper), `*` = alt untatt skråstrek, `?` = ett tegn. */
function dockerRule(rule: string): RegExp {
  let re = "";
  for (let i = 0; i < rule.length; i += 1) {
    const ch = rule.charAt(i);
    if (ch === "*" && rule.charAt(i + 1) === "*") {
      i += 1;
      if (rule.charAt(i + 1) === "/") { i += 1; re += "(?:.*/)?"; } else re += ".*";
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
/** Er stien utelatt fra bygge-konteksten? En regel treffer stien eller en av dens foreldremapper; `!` angrer; siste treff vinner (som docker). */
function dockerIgnored(rules: readonly string[], path: string): boolean {
  const parts = path.split("/");
  const candidates = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  let ignored = false;
  for (const raw of rules) {
    const negate = raw.startsWith("!");
    const rule = (negate ? raw.slice(1) : raw).replace(/^\/+/, "").replace(/\/+$/, "");
    if (rule === "") continue;
    const re = dockerRule(rule);
    if (candidates.some((c) => re.test(c))) ignored = !negate;
  }
  return ignored;
}

interface Entry { class: string; file: string; why: string; enforced_by?: string; gate?: string }
interface RouteEntry extends Entry { route: string }
interface JobEntry extends Entry { job: string; kind: string }
const REGISTER = JSON.parse(read("config/security/kill-switch-routes.json")) as { schema: string; classes: Record<string, string>; routes: RouteEntry[]; jobs: JobEntry[]; deferred: Array<{ item: string; status: string; why: string }> };
const CLASSES = ["config", "effect", "exempt", "guarded", "inbound", "read", "stop"];
const ROUTES = new Map(REGISTER.routes.map((r) => [r.route, r]));

describe("SECFIX4 register: form og innhold", () => {
  it("klassene er nøyaktig de syv definerte, og hver oppføring har gyldig klasse, eksisterende fil og begrunnelse", () => {
    expect(REGISTER.schema).toBe("jarvis.kill-switch-routes/1");
    expect(Object.keys(REGISTER.classes).sort()).toEqual(CLASSES);
    for (const entry of [...REGISTER.routes, ...REGISTER.jobs]) {
      const name = "route" in entry ? (entry as RouteEntry).route : (entry as JobEntry).job;
      expect(CLASSES, name).toContain(entry.class);
      expect(existsSync(join(ROOT, entry.file)), `${name}: ${entry.file}`).toBe(true);
      expect(entry.why.length, `${name}: why`).toBeGreaterThanOrEqual(12);
      if (entry.class === "guarded") expect((entry.enforced_by ?? "").length, `${name}: enforced_by`).toBeGreaterThanOrEqual(8);
      if (entry.class === "exempt") expect(entry.why.length, `${name}: exempt trenger en reell begrunnelse`).toBeGreaterThanOrEqual(30);
    }
  });

  it("ingen duplikater; rutenøkler har formen «POST /sti» (kun POST finnes i dag); jobb-art er kjent", () => {
    expect(new Set(REGISTER.routes.map((r) => r.route)).size).toBe(REGISTER.routes.length);
    expect(new Set(REGISTER.jobs.map((j) => j.job)).size).toBe(REGISTER.jobs.length);
    for (const r of REGISTER.routes) expect(r.route, r.route).toMatch(/^(POST|PUT|PATCH|DELETE) \/[a-z][a-z0-9_-]*(\/[a-z0-9_-]+)*$/);
    for (const j of REGISTER.jobs) expect(["daily", "interval", "timer", "starter"], j.job).toContain(j.kind);
  });

  it("en effekt-jobb har gate underBrake; ingen annen klasse har en gate", () => {
    for (const j of REGISTER.jobs) {
      if (j.class === "effect") expect(j.gate, j.job).toBe("underBrake");
      else expect(j.gate, j.job).toBeUndefined();
    }
  });

  it("kandidat 1, de fire effekt-rutene og de seks rutene som utvider tilgang/eksponering/fullmakt er klassifisert som effect (strengeste), og tvilstilfellene står der", () => {
    expect([...ROUTES.values()].filter((r) => r.class === "effect").map((r) => r.route).sort()).toEqual([
      "POST /personal/family/bootstrap", "POST /personal/family/data-tenant", "POST /personal/family/delegation/grant", "POST /personal/family/invitation/accept", "POST /personal/family/invite", "POST /personal/family/share/grant",
      "POST /vision/capture/pending", "POST /vision/capture/request", "POST /vision/capture/upload", "POST /worker/tick"
    ]);
    const effectJobs = REGISTER.jobs.filter((j) => j.class === "effect").map((j) => j.job).sort();
    expect(effectJobs).toEqual([
      "comms-reply-sweep", "evolution-radar-sweep", "executive-drain", "experience-event-consumer", "experience-ledger-projector", "finance-reconcile-sweep", "knowledge-gap-detect", "knowledge-sync-runner", "memory-reembed-boot-kick", "memory-reembed-sweep",
      "memory-retention-sweep", "neonomics-sweep", "stripe-payment-sync", "vipps-payment-sync", "wallester-sweep", "worker-executive-drain"
    ]);
  });

  it("Dockerfilen kopierer config/ inn i api-bildet (registeret leses ved oppstart)", () => {
    expect(read("infra/local/api.Dockerfile")).toMatch(/^COPY config \.\/config$/m);
  });

  it("registeret kommer med i api-bildet: stien koden leser peker til /app/config/security (WORKDIR /app), og .dockerignore holder verken config/ eller registerfilen ute (statisk kontroll; selve bildet er IKKE bygget her)", () => {
    expect(read("infra/local/api.Dockerfile")).toMatch(/^WORKDIR \/app$/m);
    expect(code("apps/api/src/kill-switch-brake.ts")).toContain('new URL("../../../config/security/kill-switch-routes.json", import.meta.url)');
    expect(posix.resolve("/app", "apps/api/src", "../../../config/security/kill-switch-routes.json")).toBe("/app/config/security/kill-switch-routes.json");
    expect(existsSync(join(ROOT, "config/security/kill-switch-routes.json"))).toBe(true);
    const rules = read(".dockerignore").split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
    expect(dockerIgnored(rules, "config/security/kill-switch-routes.json"), ".dockerignore utelater registeret").toBe(false);
    // positive kontroller: matcheren fanger det .dockerignore faktisk utelater, og de to vanligste feilene (en regel for hele config/ eller for alle json-filer)
    for (const path of ["docs/CANONICAL_SPEC.md", "node_modules/pkg/index.js", "apps/api/node_modules/pkg/index.js", ".env", ".git/HEAD"]) expect(dockerIgnored(rules, path), path).toBe(true);
    expect(dockerIgnored([...rules, "config"], "config/security/kill-switch-routes.json")).toBe(true);
    expect(dockerIgnored([...rules, "config/security"], "config/security/kill-switch-routes.json")).toBe(true);
    expect(dockerIgnored([...rules, "**/*.json"], "config/security/kill-switch-routes.json")).toBe(true);
    expect(dockerIgnored([...rules, "config", "!config/security"], "config/security/kill-switch-routes.json"), "en senere ! angrer en tidligere regel").toBe(false);
  });
});

/** Rute-literaler: alle sti-lignende strenger i filene som definerer ruter. Alt som ikke er en ren GET-side MÅ stå i registeret som POST. */
const ROUTE_FILES = [
  "apps/api/src/server.ts", "apps/api/src/vision-routes.ts", "apps/api/src/situation-signal-routes.ts", "apps/api/src/tool-ledger-routes.ts", "apps/api/src/memory-data-routes.ts", "apps/api/src/memory-data.ts",
  "apps/api/src/oidc-routes.ts", "apps/api/src/org-session-routes.ts", "apps/api/src/recovery-routes.ts", "apps/api/src/personal-routes.ts", "apps/api/src/personal-dav.ts", "apps/api/src/ai-egress-route.ts",
  "apps/api/src/experience-ledger-routes.ts", "apps/api/src/identity-profile-routes.ts", "apps/api/src/knowledge-gap-routes.ts", "apps/api/src/empire-routes.ts"
];
// WP-UI1 (UI1a): `/owner` er eier-flatens side (GET); katalogen `POST /owner/surfaces` står i registeret (klasse read).
const GET_ONLY = new Set(["/control", "/dashboard", "/health", "/live", "/ready", "/voice", "/owner", "/me/memberships", "/auth/oidc/callback", "/auth/oidc/start"]);
/** Literaler som er suffikstester (`pathname.endsWith("/preview")` i personal-routes.ts), ikke ruter; de ekte rutene er /personal/actions/preview og /personal/actions/read. */
const SUFFIX_ONLY = new Set(["/preview"]);
/** Ruter hvis sti er en navngitt konstant definert i en annen fil enn håndtereren (MEMORY_DATA_PATH i memory-data.ts, brukt av memory-data-routes.ts). */
const CONSTANT_PATHS: Record<string, { constant: string; definedIn: string }> = { "/owner/memory-data": { constant: "MEMORY_DATA_PATH", definedIn: "apps/api/src/memory-data.ts" } };
/**
 * VID regex (fiksrunde 1, F2): også stor bokstav, punktum, tilde og prosent tas med, slik at en sti som IKKE kan registreres (rutenøkkelen er a-z0-9_-) likevel SES og feller testen i stedet for å gli forbi.
 * Kommentarer er strippet av `routeCode`, så omtale av stier i dokumentasjonskommentarer teller ikke.
 */
const PATH_LITERAL = /["'](\/[A-Za-z0-9._~%-]+(?:\/[A-Za-z0-9._~%-]+)*)["']/g;
/** Kode uten kommentarer: hele kommentarlinjer (`code`) OG innlinje-blokkommentarer. */
const routeCode = (rel: string): string => code(rel).replace(/\/\*[\s\S]*?\*\//g, "");
const literals = (): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const file of ROUTE_FILES) {
    for (const m of routeCode(file).matchAll(PATH_LITERAL)) {
      const path = m[1] as string;
      out.set(path, [...(out.get(path) ?? []), file]);
    }
  }
  return out;
};

describe("SECFIX4 register: dekning av alle rute-literaler", () => {
  it("HVER sti-literal i rutefilene (utenom rene GET-sider) står i registeret som POST - en ny skrive-rute uten klassifisering feller testen", () => {
    const missing = [...literals().keys()].filter((p) => !GET_ONLY.has(p) && !SUFFIX_ONLY.has(p) && !ROUTES.has(`POST ${p}`));
    expect(missing).toEqual([]);
  });

  it("omvendt: HVER registerrute finnes som literal i en rutefil (ingen stale oppføringer), og filen i registeret er en av filene som nevner stien (eller håndtererfilen som bruker stikonstanten)", () => {
    const lits = literals();
    const stale = REGISTER.routes.filter((r) => !lits.has(r.route.replace(/^[A-Z]+ /, "")));
    expect(stale.map((r) => r.route)).toEqual([]);
    for (const r of REGISTER.routes) {
      const path = r.route.replace(/^[A-Z]+ /, "");
      const viaConstant = CONSTANT_PATHS[path];
      if (viaConstant !== undefined) {
        expect(lits.get(path), r.route).toContain(viaConstant.definedIn);
        expect(code(r.file), `${r.route}: håndtereren må bruke ${viaConstant.constant}`).toContain(viaConstant.constant);
      } else {
        expect(lits.get(path), r.route).toContain(r.file);
      }
    }
  });

  it("det finnes ingen PUT/PATCH/DELETE-rute i api-prosessen i dag (en ny må inn i registeret og få egen vurdering)", () => {
    for (const file of ROUTE_FILES) expect(code(file), file).not.toMatch(/method\s*(===|!==|==|!=)\s*["'](PUT|PATCH|DELETE)["']/);
  });

  it("rutene i registeret er unike per sti for GET-sidene: ingen registerrute ligger i GET-mengden", () => {
    for (const p of GET_ONLY) expect(ROUTES.has(`POST ${p}`) && !["/chat"].includes(p) ? p : null, p).toBeNull();
  });
});

/**
 * Blindsoner i literal-skanningen (fiksrunde 1, F2): en rute-sti som ikke står som en vanlig, hel streng i anførselstegn ser ikke skanningen over. Derfor er de formene FORBUDT i rutefilene (testen feller med forklaring i stedet
 * for å la stien gli forbi), og prefiksruting er festet til en liste. Skanningen er fortsatt NAIV kildeanalyse (en bevisst omgåelse fanges ikke), jf. runbook §5.
 */
describe("SECFIX4 register: former som ville skjult en rute for skanningen er forbudt i rutefilene", () => {
  /** Prefiks-dispatchere som delegerer til en tabell med EKSAKTE ruter (hver eksakte rute er en egen registeroppføring og fanges av literal-skanningen). En ny prefiksrute må vurderes og legges hit bevisst. */
  const ALLOWED_PREFIXES = ["/auth/oidc/", "/personal/", "/personal/actions/", "/personal/dav/", "/personal/family/", "/situations/signals/", "/tool-ledger/", "/vision/"];

  it("ingen rute-sti er bygget av en malstreng (backtick) eller satt sammen av strenger - skriv stien som en hel streng i anførselstegn, ellers ser ikke registervakten den", () => {
    for (const file of ROUTE_FILES) {
      const src = routeCode(file);
      expect(src.match(/`\/[A-Za-z0-9._~%-]/g) ?? [], `${file}: malstreng som begynner med en sti`).toEqual([]);
      expect(src.match(/["'`]\/["'`]\s*\+|\+\s*["'`]\/[A-Za-z0-9._~%-]/g) ?? [], `${file}: sammensatt sti`).toEqual([]);
    }
  });

  it("prefiksruting (startsWith med en sti) finnes KUN på den festede listen, og suffiksruting (endsWith) kun for /preview - en ny prefiksrute må vurderes og legges til bevisst", () => {
    const prefixes = new Set<string>();
    const suffixes = new Set<string>();
    for (const file of ROUTE_FILES) {
      for (const m of routeCode(file).matchAll(/startsWith\(\s*["'`](\/[^"'`]*)["'`]/g)) prefixes.add(m[1] as string);
      for (const m of routeCode(file).matchAll(/endsWith\(\s*["'`](\/[^"'`]*)["'`]/g)) suffixes.add(m[1] as string);
    }
    expect([...prefixes].sort(), "prefiksruter").toEqual(ALLOWED_PREFIXES);
    expect([...suffixes].sort(), "suffiksruter").toEqual(["/preview"]);
  });

  it("en sti i GET-mengden står aldri på samme linje som en skrive-metode (en POST-handler på en eksisterende GET-sti). Flerlinjers varianter fanges IKKE av denne naive vakten (PARTIAL, runbook §5)", () => {
    for (const file of ROUTE_FILES) {
      for (const line of routeCode(file).split("\n")) {
        for (const p of GET_ONLY) {
          if (line.includes(`"${p}"`) || line.includes(`'${p}'`)) expect(/["'](POST|PUT|PATCH|DELETE)["']/.test(line), `${file}: ${p} er en GET-side, men står sammen med en skrive-metode: ${line.trim().slice(0, 120)}`).toBe(false);
        }
      }
    }
  });

  it("hver rutefil som server.ts importerer en handleXxxRoute fra er med i skanningen (en ny rutefil må inn i ROUTE_FILES)", () => {
    const imported = [...read("apps/api/src/server.ts").matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/([A-Za-z0-9-]+\.ts)"/g)]
      .filter((m) => /\bhandle[A-Za-z]*Route\b/.test(m[1] as string)).map((m) => `apps/api/src/${m[2] as string}`).sort();
    expect(imported.length).toBeGreaterThanOrEqual(8);
    for (const file of imported) expect(ROUTE_FILES, file).toContain(file);
  });
});

describe("SECFIX4 register: planlagte kjøringer", () => {
  const dailyNames = (): string[] => [...code("apps/api/src/main.ts").matchAll(/new DailyScheduler\(\s*pool\s*(?:,\s*"([a-z0-9-]+)")?/g)].map((m) => m[1] ?? "daily-brief");

  it("HVER DailyScheduler-jobb i main.ts har en registeroppføring (kind daily) og omvendt - ingen jobb uten klasse", () => {
    expect(dailyNames().sort()).toEqual(REGISTER.jobs.filter((j) => j.kind === "daily").map((j) => j.job).sort());
  });

  /**
   * ALLE .ts-filer under apps/api/src (rekursivt, ikke bare main.ts) unntatt worker-main.ts (egen prosess; den skannes like strengt av `secfix4-worker-register-guard`). Jobber som startes INNE i moduler (modules/**) er bare synlige her gjennom api-prosessens egne
   * start-kall (f.eks. `startVisionPoller` i vision-runtime.ts); modulene skannes ikke (runbook §5).
   */
  const apiSources = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (rel.endsWith(".ts") && !rel.endsWith("worker-main.ts")) out.push(rel);
      }
    };
    walk("apps/api/src");
    return out.sort();
  };
  const perFile = (re: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const rel of apiSources()) {
      const n = (code(rel).match(re) ?? []).length;
      if (n > 0) out[rel] = n;
    }
    return out;
  };
  const registered = (file: string): number => REGISTER.jobs.filter((j) => j.file === file && (j.kind === "interval" || j.kind === "timer")).length;

  it("HVER setInterval-jobb i api-prosessen er registrert: ALLE referanser (også alias som `const every = setInterval`) per fil er festet, og registeret har like mange interval/timer-oppføringer per fil", () => {
    // Antall REFERANSER til setInterval per fil (kall, alias og typeof). worker-registry-wiring har 3 kall + 2 typereferanser.
    const EXPECTED_INTERVALS: Record<string, number> = {
      // WP-WIRE1a: 4 -> 3 (30 s-tidtakeren for den tomme `deviceRegistry.refresh()` er fjernet)
      "apps/api/src/main.ts": 3, "apps/api/src/follow-up-push.ts": 1, "apps/api/src/heartbeat-sender.ts": 1, "apps/api/src/claude-budget-surfaces.ts": 1, "apps/api/src/recovery-wiring.ts": 1,
      "apps/api/src/comms-wiring.ts": 1, "apps/api/src/mc-security-events.ts": 1, "apps/api/src/incident-producers.ts": 1, "apps/api/src/worker-registry-wiring.ts": 5, "apps/api/src/telephony-wiring.ts": 1, "apps/api/src/diagnostic-index-wiring.ts": 1,
      // WP-CI1a: ÉN referanse i den felles løkkefabrikken for BEGGE jobbene (`experience-ledger-projector`, `experience-ledger-retention`)
      "apps/api/src/experience-ledger-wiring.ts": 1,
      // WP-JX7a: ÉN referanse i løkkefabrikken for BEGGE jobbene (`knowledge-gap-detect`, `knowledge-gap-sweep`)
      "apps/api/src/knowledge-gap-wiring.ts": 1
    };
    expect(perFile(/\bsetInterval\b/g)).toEqual(EXPECTED_INTERVALS);
    expect(registered("apps/api/src/main.ts")).toBe(4); // 3 setInterval + 1 setTimeout (boot-kick)
    for (const file of Object.keys(EXPECTED_INTERVALS).filter((f) => f !== "apps/api/src/main.ts" && f !== "apps/api/src/worker-registry-wiring.ts")) expect(registered(file), file).toBeGreaterThanOrEqual(1);
    expect(registered("apps/api/src/worker-registry-wiring.ts")).toBe(1);
  });

  it("HVER setTimeout i api-prosessen er enten en registrert jobb eller en kjent frist: antall referanser per fil (alle filer under apps/api/src) er festet - en ny setTimeout, også i en NY fil, feller testen til den er klassifisert", () => {
    // main.ts: 1 = oppstartskicket (registrert jobb memory-reembed-boot-kick). Øvrige: I/O-frister (fetch/guard/avbrudd), første-tikk-forsinkelser INNE i allerede registrerte jobber, og stopp-frister.
    // kill-switch-brake.ts: 3 = kallerens lesefrist for bremsen (`BRAKE_READ_TIMEOUT_MS`), lesingens egen levetid (SECFIX4b, `BRAKE_READ_ABORT_MS`) og revisjonsfristen for et avslag (SECFIX4b, `BRAKE_AUDIT_DEADLINE_MS`): tre frister, ingen jobber.
    // org-runtime-wiring.ts: 2 = tidsgrensen for listen over rotasjonsmål (WP-MC9 del b; typen og kallet): en frist, ingen jobb.
    // audit-chain-wiring.ts: 1 = fristen for å registrere helsesjekken selv om første verifiseringsrunde henger (WP-MC13b, `AUDIT_CHAIN_FIRST_ROUND_DEADLINE_MS`): en frist, ingen jobb (rundene drives av vakthundens tikk).
    // connector-freeze.ts: 2 = lesingens levetid og kallerens frist for frys-tilstanden på veiene utenom ToolGateway (`CONNECTOR_FREEZE_READ_TIMEOUT_MS`): to frister, ingen jobber.
    const EXPECTED_TIMEOUTS: Record<string, number> = {
      "apps/api/src/audit-chain-wiring.ts": 1, "apps/api/src/backup-status.ts": 1, "apps/api/src/connector-freeze.ts": 2, "apps/api/src/control-center/privacy.ts": 2, "apps/api/src/follow-up-push.ts": 1, "apps/api/src/heartbeat-sender.ts": 2, "apps/api/src/http-guard.ts": 1,
      "apps/api/src/incident-producers.ts": 1, "apps/api/src/kill-switch-brake.ts": 3,"apps/api/src/local-endpoint-guard.ts": 1, "apps/api/src/main.ts": 1, "apps/api/src/org-runtime-wiring.ts": 2, "apps/api/src/radar-url-guard.ts": 1, "apps/api/src/recovery-routes.ts": 1,
      "apps/api/src/server.ts": 1, "apps/api/src/vault-v2-wiring.ts": 1, "apps/api/src/watchdog-heartbeat.ts": 1, "apps/api/src/worker-registry-wiring.ts": 4
    };
    expect(perFile(/\bsetTimeout\b/g)).toEqual(EXPECTED_TIMEOUTS);
    expect(REGISTER.jobs.some((j) => j.job === "memory-reembed-boot-kick" && j.kind === "timer" && j.file === "apps/api/src/main.ts")).toBe(true);
  });

  it("DailyScheduler: `new DailyScheduler(` finnes KUN i main.ts, og ALLE referanser (også alias/import) per fil er festet - en ny daglig jobb i en NY fil feller testen", () => {
    expect(perFile(/new DailyScheduler\(/g)).toEqual({ "apps/api/src/main.ts": dailyNames().length });
    expect(perFile(/\bDailyScheduler\b/g)).toEqual({ "apps/api/src/control-center/integration.ts": 2, "apps/api/src/control-center/operations.ts": 3, "apps/api/src/main.ts": dailyNames().length + 1 });
  });

  it("HVER startXxx(...)-starter i ALLE filer under apps/api/src er kjent per fil (en ny starter, også i en NY fil eller kalt fra en annen fil enn main.ts, feller testen)", () => {
    const EXPECTED_STARTERS: Record<string, string[]> = {
      "apps/api/src/authority-v2-wiring.ts": ["startAuthorityV2"], "apps/api/src/claude-budget-surfaces.ts": ["startClaudeBudgetAlerts"], "apps/api/src/comms-wiring.ts": ["startRetentionSweep", "startSweeps"],
      "apps/api/src/company-lock-wiring.ts": ["startCompanyLock"], "apps/api/src/connections-wiring.ts": ["startConnections"], "apps/api/src/device-trust-wiring.ts": ["startDeviceTrust"],
      "apps/api/src/follow-up-push.ts": ["startFollowUpPush"], "apps/api/src/heartbeat-sender.ts": ["startUptimeHeartbeat"], "apps/api/src/incident-producers.ts": ["startApiIncidentProducers"],
      // WP-DX3a: diagnoseprosjektoren (bak JARVIS_DIAGNOSTIC_INDEX_ENABLED); jobben `diagnostic-index-projector` i registeret
      "apps/api/src/diagnostic-index-wiring.ts": ["startDiagnosticIndexProjector"],
      // WP-CI1a: erfaringsregisteret (bak JARVIS_CI_EXPERIENCE); jobbene `experience-ledger-projector` (effect, underBrake) og `experience-ledger-retention` (stop) i registeret
      "apps/api/src/experience-ledger-wiring.ts": ["startExperienceLedger"],
      // WP-DX1b: utboks-konsumentene (bak JARVIS_EVENT_BACKBONE og erfaringsregisteret); jobben `experience-event-consumer` (effect, underBrake) i registeret. Løkken bruker erfaringsregisterets fabrikk (ingen egen setInterval).
      "apps/api/src/event-consumers.ts": ["startEventConsumers"],
      // WP-JX7a: kunnskapshullene (bak JARVIS_KNOWLEDGE_GAP); jobbene `knowledge-gap-detect` (effect, underBrake) og `knowledge-gap-sweep` (stop) i registeret
      "apps/api/src/knowledge-gap-wiring.ts": ["startKnowledgeGaps"],
      "apps/api/src/main.ts": ["startApiIncidentProducers", "startDiagnosticIndexProjector", "startEventConsumers", "startExperienceLedger", "startFollowUpPush", "startKnowledgeGaps", "startSweeps", "startUptimeHeartbeat", "startWorkerRegistry"], "apps/api/src/mc-membership.ts": ["startMcMembershipV2"],
      "apps/api/src/mc-security-events.ts": ["startMcSecurityEvents"], "apps/api/src/org-sessions-wiring.ts": ["startOrgSessions"],
      // WP-EV11: oppstartskoblingen (bygger kjøretiden og returnerer den); selve nattjobben `evolution-outcome-ledger-sweep` er en DailyScheduler-jobb i main.ts og står i registeret
      "apps/api/src/outcome-ledger-wiring.ts": ["startOutcomeLedger"],
      // WP-MC10: oppstartskoblingen for org-budsjettet (probe og bygging av portene); ingen planlagt kjøring
      "apps/api/src/finance-org-wiring.ts": ["startFinanceOrg"],
      // WP-MC9: oppstartskoblingen for org-runtime (prober og porter); ingen planlagt kjøring
      "apps/api/src/org-runtime-wiring.ts": ["startOrgRuntime"],
      // WP-MC6b: oppstartskoblingen for AI-grensen (flagg, migrasjonssjekk og bygging av porten); ingen planlagt kjøring
      "apps/api/src/ai-egress-wiring.ts": ["startAiEgress"],
      // ikke jobber: en dato-hjelper, et varselsfelt og en CLI-rotasjon
      "apps/api/src/personal-family-readers.ts": ["startOfLocalDayMs"], "apps/api/src/recovery-routes.ts": ["startNotification"], "apps/api/src/vault-refs-cli.ts": ["startRotation"],
      "apps/api/src/recovery-wiring.ts": ["startRecovery"], "apps/api/src/vault-v2-wiring.ts": ["startVaultV2"], "apps/api/src/vision-runtime.ts": ["startVisionPoller"],
      "apps/api/src/watchdog-heartbeat.ts": ["startWatchdogHeartbeat"], "apps/api/src/worker-registry-wiring.ts": ["startWorkerRegistry"],
      // WP-JX5a: telefonisveipet (utløp, gjenoppretting, oppbevaring; aldri oppringing) - jobben `telephony-sweep` står i registeret.
      "apps/api/src/telephony-wiring.ts": ["startSweeps"]
    };
    const found: Record<string, string[]> = {};
    for (const rel of apiSources()) {
      const names = [...new Set([...code(rel).matchAll(/\b(start[A-Z][A-Za-z0-9]*)\(/g)].map((m) => m[1] as string))].sort();
      if (names.length > 0) found[rel] = names;
    }
    expect(found).toEqual(EXPECTED_STARTERS);
    const names = new Set(REGISTER.jobs.map((j) => j.job));
    for (const needed of ["incident-producers", "diagnostic-index-projector", "follow-up-push", "comms-reply-sweep", "comms-retention-sweep", "uptime-heartbeat", "worker-registry-heartbeat", "telegram-command-poller", "situation-signals", "connections-event-queue", "vision-poller"]) expect(names.has(needed), needed).toBe(true);
  });

  it("vision-polleren (startet av startVisionPoller i vision-runtime.ts, en setTimeout-kjede INNE i modulen) er registrert som guarded og peker på stoppvakten som faktisk nekter", () => {
    const job = REGISTER.jobs.find((j) => j.job === "vision-poller");
    expect(job).toMatchObject({ kind: "timer", class: "guarded", file: "apps/api/src/vision-runtime.ts" });
    expect(job?.enforced_by ?? "").toContain("createVisionPollerGuard");
    const runtime = code("apps/api/src/vision-runtime.ts");
    expect(runtime).toMatch(/guard:\s*createVisionPollerGuard\(/);
    expect(runtime).toMatch(/killSwitch\.isActiveDurable\(\)[\s\S]{0,200}isFrozenDurable\("home-assistant"\)[\s\S]{0,200}isRevokedDurable\("JARVIS_HA_TOKEN"\)/);
  });

  it("worker-main.ts er utenfor denne skanningen fordi den har sin egen vakt (secfix4-worker-register-guard); den står ikke lenger som DEFERRED, og registeret har oppføringer for den", () => {
    expect(REGISTER.deferred.some((d) => d.item.includes("worker-main.ts") && d.status === "DEFERRED")).toBe(false);
    expect(REGISTER.jobs.filter((j) => j.file === "apps/api/src/worker-main.ts").length).toBeGreaterThanOrEqual(4);
    expect(existsSync(join(ROOT, "apps/api/test/secfix4-worker-register-guard.test.ts"))).toBe(true);
  });
});

describe("SECFIX4 kobling (RØD mot koden før fiksen): bremsen er faktisk koblet inn på hvert håndhevingspunkt", () => {
  // Boolean-påstander (ikke toMatch på hele filen): en rød test skal ikke skrive ut kildekode.
  const has = (src: string, re: RegExp): boolean => re.test(src);

  it("main.ts gir ApiDeps en emergencyBrake med den DELTE durable bryteren (samme killSwitch som gatewayen) OG runtime-poolen (uten poolen skrives ingen revisjonsrad for et avvist kall)", () => {
    expect(has(code("apps/api/src/main.ts"), /emergencyBrake\s*:\s*\{\s*killSwitch\s*,\s*pool\s*[,}]/), "main.ts: emergencyBrake: { killSwitch, pool } i ApiDeps (selve instansen, ikke en stand-in)").toBe(true);
  });

  it("main.ts gir kommunikasjonskjøretiden den DELTE bryteren (uten den har svar-sveipet ingen bremse å lese og hopper alltid over)", () => {
    const main = code("apps/api/src/main.ts");
    const at = main.indexOf("buildCommsRuntime({");
    expect(at, "buildCommsRuntime-kallet finnes").toBeGreaterThan(0);
    expect(has(main.slice(at, main.indexOf("\n  });", at)), /\bkillSwitch\b/), "main.ts: buildCommsRuntime({ ..., killSwitch, ... })").toBe(true);
    expect(has(code("apps/api/src/comms-wiring.ts"), /readonly killSwitch\?\s*:\s*BrakeReader/), "comms-wiring.ts: CommsRuntimeInput.killSwitch?: BrakeReader").toBe(true);
  });

  it("HVER effekt-jobb i main.ts er pakket i underBrake(<bremse>, «<jobb>», ...), og kommunikasjonssveipet i comms-wiring.ts likeså", () => {
    const main = code("apps/api/src/main.ts");
    const jobs = REGISTER.jobs.filter((j) => j.class === "effect" && j.file === "apps/api/src/main.ts").map((j) => j.job);
    expect(jobs.length).toBe(10);
    // Første argument er NØYAKTIG den delte bryteren (ikke `undefined` eller en lokal stand-in som ville gjort omslutningen til en null-operasjon eller en alltid-hopp).
    // SECFIX4b: de daglige jobbene går gjennom `underBrakeDaily` (samme kjerne, men svaret sier HVORFOR en dag ble hoppet over); alle andre effekt-jobber gjennom `underBrake`.
    const dailyJobs = new Set(REGISTER.jobs.filter((j) => j.class === "effect" && j.kind === "daily" && j.file === "apps/api/src/main.ts").map((j) => j.job));
    for (const job of jobs.filter((j) => j !== "executive-drain")) {
      const fn = dailyJobs.has(job) ? "underBrakeDaily" : "underBrake";
      expect(has(main, new RegExp(`${fn}\\(\\s*killSwitch\\s*,\\s*"${job}"`)), `main.ts: ${fn}(killSwitch, "${job}", ...)`).toBe(true);
    }
    // F8: executive-drain-tikket er trukket ut i `executiveDrainTick` (kill-switch-brake.ts), DET ENE stedet underBrake kalles for den jobben (demperen og feilhåndteringen er testet direkte); main.ts må gi tikket den DELTE bryteren og bruke det som intervallfunksjon.
    expect(jobs, "executive-drain er en effekt-jobb i main.ts").toContain("executive-drain");
    expect(has(main, /setInterval\(\s*executiveDrainTick\(\s*killSwitch\s*,/), "main.ts: setInterval(executiveDrainTick(killSwitch, ...), 2_000)").toBe(true);
    expect(has(code("apps/api/src/kill-switch-brake.ts"), /underBrake\(\s*brake\s*,\s*EXECUTIVE_DRAIN_JOB\s*,\s*\(\)\s*=>\s*drain\(\s*mayContinue\s*\)\s*,\s*\{\s*logEveryMs\s*:\s*EXECUTIVE_DRAIN_LOG_EVERY_MS\s*\}\s*\)\s*\.catch\(\s*onError\s*\)/), "kill-switch-brake.ts: executiveDrainTick pakker drain i underBrake med demperen og fanger feil").toBe(true);
    expect(has(code("apps/api/src/kill-switch-brake.ts"), /const mayContinue\s*=\s*\(\)\s*:\s*Promise<boolean>\s*=>\s*underBrake\(\s*brake\s*,\s*EXECUTIVE_DRAIN_JOB\s*,\s*async\s*\(\)\s*=>\s*undefined\s*,\s*\{\s*logEveryMs\s*:\s*EXECUTIVE_DRAIN_LOG_EVERY_MS\s*\}\s*\)/), "kill-switch-brake.ts: mayContinue er en ny lesing av bremsen (samme jobb, samme demper)").toBe(true);
    expect(has(code("apps/api/src/comms-wiring.ts"), /underBrake\(\s*input\.killSwitch\s*,\s*"comms-reply-sweep"/), "comms-wiring.ts: underBrake(input.killSwitch, comms-reply-sweep)").toBe(true);
    // WP-DX1b: hele konsumentrunden står under den delte bryteren (jobbnavnet er konstanten med registerets navn), og main.ts gir den DELTE bryteren.
    expect(code("apps/api/src/event-consumers.ts")).toContain('export const EVENT_CONSUMER_JOB = "experience-event-consumer";');
    expect(has(code("apps/api/src/event-consumers.ts"), /await underBrake\(\s*killSwitch\s*,\s*EVENT_CONSUMER_JOB\s*,\s*drain\s*,/), "event-consumers.ts: underBrake(killSwitch, EVENT_CONSUMER_JOB, drain, ...)").toBe(true);
    expect(has(main, /startEventConsumers\(\{[^}]*\bkillSwitch\b/), "main.ts: startEventConsumers({ ..., killSwitch, ... })").toBe(true);
  });

  it("HVER daglig effekt-jobb i main.ts er hele tilbakekallet i `.start(() => underBrakeDaily(<bremse>, «<jobb>», ...))` til SIN DailyScheduler, og svaret fra underBrakeDaily returneres uendret (utfallet sier om bremsen var PÅ eller ulesbar; en hoppet dag ser aldri ut som en vanlig fullføring)", () => {
    const main = code("apps/api/src/main.ts");
    const daily = REGISTER.jobs.filter((j) => j.class === "effect" && j.kind === "daily" && j.file === "apps/api/src/main.ts").map((j) => j.job).sort();
    expect(daily).toEqual([
      "evolution-radar-sweep", "finance-reconcile-sweep", "memory-reembed-sweep", "memory-retention-sweep", "neonomics-sweep", "stripe-payment-sync", "vipps-payment-sync", "wallester-sweep"
    ]);
    expect(has(main, /import\s*\{[^}]*\bunderBrakeDaily\b[^}]*\}\s*from\s*"\.\/kill-switch-brake\.ts"/), "main.ts importerer underBrakeDaily fra kill-switch-brake.ts").toBe(true);
    expect(main.includes("skippedUnlessRan"), "den gamle boolske oversettelsen (som mistet årsaken) er ikke i bruk").toBe(false);
    /** Indeksen til `)` som lukker `(` på `open` (naiv tellning; de åtte utsagnene har ingen strenger med parenteser). */
    const closingParen = (src: string, open: number): number => {
      let depth = 0;
      for (let i = open; i < src.length; i += 1) {
        if (src[i] === "(") depth += 1;
        else if (src[i] === ")") { depth -= 1; if (depth === 0) return i; }
      }
      return -1;
    };
    for (const job of daily) {
      const call = `underBrakeDaily(killSwitch, "${job}"`;
      const at = main.indexOf(call);
      expect(at, `${job}: underBrakeDaily-kallet finnes`).toBeGreaterThan(0);
      expect(main.indexOf(call, at + 1), `${job}: kallet står kun ÉN gang`).toBe(-1);
      expect(main.includes(`underBrake(killSwitch, "${job}"`), `${job}: ikke også den rene underBrake (den ville gitt en hoppet dag som vanlig fullføring)`).toBe(false);
      // kallet står som hele tilbakekallet til DailyScheduleren for SAMME jobb
      const scheduler = main.lastIndexOf("new DailyScheduler(", at);
      expect(scheduler, `${job}: en DailyScheduler rett foran kallet`).toBeGreaterThan(0);
      const before = main.slice(scheduler, at);
      expect(before.includes(`"${job}"`), `${job}: DailyScheduler og underBrakeDaily har samme jobbnavn`).toBe(true);
      expect(/\.start\(\(\)\s*=>\s*$/.test(before), `${job}: .start(() => underBrakeDaily(...))`).toBe(true);
      // svaret returneres uendret: rett etter parentesen som lukker underBrakeDaily kommer parentesen som lukker `.start(` og semikolon (ingen `.then(...)` som kan sluke utfallet)
      const close = closingParen(main, at + "underBrakeDaily".length);
      expect(main.slice(close + 1, close + 3), `${job}: ingenting etter underBrakeDaily(...) før .start(...) lukkes`).toBe(");");
    }
  });

  it("server.ts: ALLE resolveFromGrant-kall sender res (ellers kan bremsen omgås), og funksjonen kaller routeBrake etter vellykket verifisering", () => {
    const server = code("apps/api/src/server.ts");
    const calls = [...server.matchAll(/(?<!function )resolveFromGrant\(([^)]*)\)/g)].map((m) => (m[1] as string).split(",").map((s) => s.trim()));
    expect(calls.length).toBeGreaterThanOrEqual(15);
    for (const args of calls) expect(args.length, args.join(",")).toBe(3);
    for (const args of calls) expect(args[2], args.join(",")).toBe("res");
    // selve funksjonen bor i den beskyttede `security-request-identity.ts`; server.ts henter den derfra og definerer den ikke selv
    expect(server.includes("function resolveFromGrant("), "server.ts har ingen egen resolveFromGrant").toBe(false);
    expect(has(server, /const \{ resolveFromGrant, requireOwner \} = makeRequestIdentity\(/), "server.ts: resolveFromGrant hentes fra makeRequestIdentity").toBe(true);
    // makeRequestIdentity er importen fra den beskyttede filen, og ingen annen binding i server.ts kan skygge for den eller for det den gir
    expect(bindingsOf("apps/api/src/server.ts", "makeRequestIdentity"), "server.ts: makeRequestIdentity importeres fra security-request-identity.ts").toEqual(["import:./security-request-identity.ts"]);
    for (const name of ["resolveFromGrant", "requireOwner"]) expect(bindingsOf("apps/api/src/server.ts", name), `server.ts: ${name} bindes kun av destruktureringen`).toEqual(["BindingElement:makeRequestIdentity"]);
    expect(bindingsOf("apps/api/src/server.ts", "stepUpDenial"), "server.ts: stepUpDenial er importen fra step-up.ts og skygges aldri").toEqual(["import:./step-up.ts"]);
    const identity = code("apps/api/src/security-request-identity.ts");
    const start = identity.indexOf("async function resolveFromGrant(");
    const body = identity.slice(start, identity.indexOf("async function requireOwner(", start));
    expect(start, "resolveFromGrant finnes").toBeGreaterThan(0);
    expect(has(body, /routeBrake\(/), "resolveFromGrant kaller routeBrake").toBe(true);
    expect(body.indexOf("routeBrake("), "routeBrake kommer ETTER verifisering av grant").toBeGreaterThan(body.indexOf("grants.verify("));
  });

  it("de to multipleksede rutene kaller håndterer-bremsen for den utvidende handlingen: ETTER steg-opp, FØR bekreftelsen og FØR skrivingen (en `active`-sesjon får samme 403 med bremsen PÅ og AV)", () => {
    const oidc = code("apps/api/src/oidc-routes.ts");
    const links = oidc.slice(oidc.indexOf("async function handleLinks("));
    expect(links.length, "handleLinks finnes").toBeGreaterThan(100);
    const brakeAt = links.indexOf('h.brakeExpanding(identity, "link")');
    expect(brakeAt, "oidc-routes.ts: link kalles gjennom h.brakeExpanding").toBeGreaterThan(0);
    expect(brakeAt, "ETTER steg-opp").toBeGreaterThan(links.indexOf("ownerStepUpDenial("));
    expect(brakeAt, "FØR bekreftelsen").toBeLessThan(links.indexOf('body["confirm"] !== phrase'));
    expect(brakeAt, "FØR skrivingen").toBeLessThan(links.indexOf("deps.links.createLink("));
    const server = code("apps/api/src/server.ts");
    const from = server.indexOf('url.pathname === "/owner/business-tenants"');
    expect(from, "business-tenants-grenen finnes").toBeGreaterThan(0);
    const handler = server.slice(from, server.indexOf('url.pathname === "/confirmations"', from));
    const callAt = handler.indexOf('brakeExpandingAction(deps.emergencyBrake, res, identity, "provision")');
    expect(callAt, "server.ts: provision kalles gjennom brakeExpandingAction(deps.emergencyBrake, res, identity, ...)").toBeGreaterThan(0);
    expect(callAt, "ETTER steg-opp").toBeGreaterThan(handler.indexOf('stepUpDenial(identity, "provision_business_tenant")'));
    expect(callAt, "ETTER forhåndsvisningen (som virker under bremsen)").toBeGreaterThan(handler.indexOf('action === "preview"'));
    expect(callAt, "FØR bekreftelsen").toBeLessThan(handler.indexOf('parsedBody["confirm"] !== true'));
    expect(callAt, "FØR skrivingen").toBeLessThan(handler.indexOf("provisionBusinessTenant("));
    expect(has(server, /brakeExpanding:\s*async\s*\(identity,\s*action\)\s*=>\s*\{[^}]{0,300}brakeExpandingAction\(deps\.emergencyBrake,\s*res,\s*identity,\s*action\)/), "server.ts: OidcRouteHelpers.brakeExpanding bruker den delte bremsen og res").toBe(true);
  });

  it("server.ts: createApiServer leser og validerer registeret ved oppstart (en ugyldig eller manglende fil stopper her, aldri midt i en forespørsel)", () => {
    const server = code("apps/api/src/server.ts");
    const start = server.indexOf("export function createApiServer(");
    expect(start, "createApiServer finnes").toBeGreaterThan(0);
    expect(has(server.slice(start, start + 300), /brakeRegister\(\)/), "server.ts: brakeRegister() helt først i createApiServer").toBe(true);
  });

  it("server.ts: forespørselens rutenøkkel registreres i createServer-løkken, json() legger på markøren, og den grant-løse dev-ruten /worker/tick har sin egen bremsesjekk", () => {
    const server = code("apps/api/src/server.ts");
    expect(has(server, /registerBrakeRoute\(res,/), "server.ts: registerBrakeRoute(res, ...)").toBe(true);
    const jsonAt = server.indexOf("function json(");
    expect(jsonAt, "json() finnes").toBeGreaterThan(0);
    expect(has(server.slice(jsonAt, jsonAt + 500), /withBrakeMarker\(res,\s*body\)/), "server.ts: json() bruker withBrakeMarker(res, body)").toBe(true);
    const tickAt = server.indexOf('url.pathname === "/worker/tick"');
    expect(tickAt, "/worker/tick-grenen finnes").toBeGreaterThan(0);
    const tick = server.slice(tickAt, tickAt + 900);
    expect(has(tick, /routeBrake\(/), "server.ts: /worker/tick kaller routeBrake").toBe(true);
    expect(tick.indexOf("routeBrake("), "routeBrake FØR drain").toBeLessThan(tick.indexOf("drain()"));
  });
});
