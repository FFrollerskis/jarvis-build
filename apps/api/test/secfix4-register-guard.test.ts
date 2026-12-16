import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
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
      "comms-reply-sweep", "evolution-radar-sweep", "executive-drain", "finance-reconcile-sweep", "memory-reembed-boot-kick", "memory-reembed-sweep", "memory-retention-sweep",
      "neonomics-sweep", "stripe-payment-sync", "vipps-payment-sync", "wallester-sweep"
    ]);
  });

  it("Dockerfilen kopierer config/ inn i api-bildet (registeret leses ved oppstart)", () => {
    expect(read("infra/local/api.Dockerfile")).toMatch(/^COPY config \.\/config$/m);
  });
});

/** Rute-literaler: alle sti-lignende strenger i filene som definerer ruter. Alt som ikke er en ren GET-side MÅ stå i registeret som POST. */
const ROUTE_FILES = [
  "apps/api/src/server.ts", "apps/api/src/vision-routes.ts", "apps/api/src/situation-signal-routes.ts", "apps/api/src/tool-ledger-routes.ts", "apps/api/src/memory-data-routes.ts", "apps/api/src/memory-data.ts",
  "apps/api/src/oidc-routes.ts", "apps/api/src/org-session-routes.ts", "apps/api/src/recovery-routes.ts", "apps/api/src/personal-routes.ts", "apps/api/src/personal-dav.ts"
];
const GET_ONLY = new Set(["/control", "/dashboard", "/health", "/live", "/ready", "/voice", "/me/memberships", "/auth/oidc/callback", "/auth/oidc/start"]);
/** Literaler som er suffikstester (`pathname.endsWith("/preview")` i personal-routes.ts), ikke ruter; de ekte rutene er /personal/actions/preview og /personal/actions/read. */
const SUFFIX_ONLY = new Set(["/preview"]);
/** Ruter hvis sti er en navngitt konstant definert i en annen fil enn håndtereren (MEMORY_DATA_PATH i memory-data.ts, brukt av memory-data-routes.ts). */
const CONSTANT_PATHS: Record<string, { constant: string; definedIn: string }> = { "/owner/memory-data": { constant: "MEMORY_DATA_PATH", definedIn: "apps/api/src/memory-data.ts" } };
const PATH_LITERAL = /["'](\/[a-z][a-z0-9_-]*(?:\/[a-z0-9_-]+)*)["']/g;
const literals = (): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const file of ROUTE_FILES) {
    for (const m of code(file).matchAll(PATH_LITERAL)) {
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

describe("SECFIX4 register: planlagte kjøringer", () => {
  const dailyNames = (): string[] => [...code("apps/api/src/main.ts").matchAll(/new DailyScheduler\(\s*pool\s*(?:,\s*"([a-z0-9-]+)")?/g)].map((m) => m[1] ?? "daily-brief");

  it("HVER DailyScheduler-jobb i main.ts har en registeroppføring (kind daily) og omvendt - ingen jobb uten klasse", () => {
    expect(dailyNames().sort()).toEqual(REGISTER.jobs.filter((j) => j.kind === "daily").map((j) => j.job).sort());
  });

  it("HVER setInterval/setTimeout-jobb i api-prosessen er registrert: antall per fil er festet, og registeret har like mange interval/timer-oppføringer per fil", () => {
    const EXPECTED_INTERVALS: Record<string, number> = {
      "apps/api/src/main.ts": 4, "apps/api/src/follow-up-push.ts": 1, "apps/api/src/heartbeat-sender.ts": 1, "apps/api/src/claude-budget-surfaces.ts": 1, "apps/api/src/recovery-wiring.ts": 1,
      "apps/api/src/comms-wiring.ts": 1, "apps/api/src/mc-security-events.ts": 1, "apps/api/src/incident-producers.ts": 1, "apps/api/src/worker-registry-wiring.ts": 3
    };
    const found: Record<string, number> = {};
    const walk = (dir: string): void => {
      for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (rel.endsWith(".ts") && !rel.endsWith("worker-main.ts")) {
          const n = (code(rel).match(/\bsetInterval\(/g) ?? []).length;
          if (n > 0) found[relative("", rel)] = n;
        }
      }
    };
    walk("apps/api/src");
    expect(found).toEqual(EXPECTED_INTERVALS);
    const registered = (file: string): number => REGISTER.jobs.filter((j) => j.file === file && (j.kind === "interval" || j.kind === "timer")).length;
    expect(registered("apps/api/src/main.ts")).toBe(5); // 4 setInterval + 1 setTimeout (boot-kick)
    for (const file of Object.keys(EXPECTED_INTERVALS).filter((f) => f !== "apps/api/src/main.ts" && f !== "apps/api/src/worker-registry-wiring.ts")) expect(registered(file), file).toBeGreaterThanOrEqual(1);
    expect(registered("apps/api/src/worker-registry-wiring.ts")).toBe(1);
    expect((code("apps/api/src/main.ts").match(/\bsetTimeout\(/g) ?? []).length).toBe(1);
  });

  it("HVER startXxx-starter i main.ts er kjent og dekket av en registeroppføring (en ny starter feller testen)", () => {
    const starters = [...new Set([...code("apps/api/src/main.ts").matchAll(/\b(start[A-Z][A-Za-z]+)\(/g)].map((m) => m[1] as string))].sort();
    expect(starters).toEqual(["startApiIncidentProducers", "startFollowUpPush", "startSweeps", "startUptimeHeartbeat", "startWorkerRegistry"]);
    const names = new Set(REGISTER.jobs.map((j) => j.job));
    for (const needed of ["incident-producers", "follow-up-push", "comms-reply-sweep", "comms-retention-sweep", "uptime-heartbeat", "worker-registry-heartbeat", "telegram-command-poller", "situation-signals", "connections-event-queue"]) expect(names.has(needed), needed).toBe(true);
  });

  it("worker-main.ts er eksplisitt utenfor omfang og står som DEFERRED i registeret", () => {
    expect(REGISTER.deferred.some((d) => d.item.includes("worker-main.ts") && d.status === "DEFERRED")).toBe(true);
  });
});

describe("SECFIX4 kobling (RØD mot koden før fiksen): bremsen er faktisk koblet inn på hvert håndhevingspunkt", () => {
  // Boolean-påstander (ikke toMatch på hele filen): en rød test skal ikke skrive ut kildekode.
  const has = (src: string, re: RegExp): boolean => re.test(src);

  it("main.ts gir ApiDeps en emergencyBrake med den DELTE durable bryteren (samme killSwitch som gatewayen)", () => {
    expect(has(code("apps/api/src/main.ts"), /emergencyBrake\s*:\s*\{\s*killSwitch\s*[,}]/), "main.ts: emergencyBrake: { killSwitch, ... } i ApiDeps (selve instansen, ikke en stand-in)").toBe(true);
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
    // Første argument er NØYAKTIG den delte bryteren (ikke `undefined` eller en lokal stand-in som ville gjort omslutningen til en null-operasjon eller en alltid-hopp)
    for (const job of jobs) expect(has(main, new RegExp(`underBrake\\(\\s*killSwitch\\s*,\\s*"${job}"`)), `main.ts: underBrake(killSwitch, "${job}", ...)`).toBe(true);
    expect(has(code("apps/api/src/comms-wiring.ts"), /underBrake\(\s*input\.killSwitch\s*,\s*"comms-reply-sweep"/), "comms-wiring.ts: underBrake(input.killSwitch, comms-reply-sweep)").toBe(true);
  });

  it("server.ts: ALLE resolveFromGrant-kall sender res (ellers kan bremsen omgås), og funksjonen kaller routeBrake etter vellykket verifisering", () => {
    const server = code("apps/api/src/server.ts");
    const calls = [...server.matchAll(/(?<!function )resolveFromGrant\(([^)]*)\)/g)].map((m) => (m[1] as string).split(",").map((s) => s.trim()));
    expect(calls.length).toBeGreaterThanOrEqual(15);
    for (const args of calls) expect(args.length, args.join(",")).toBe(3);
    for (const args of calls) expect(args[2], args.join(",")).toBe("res");
    const start = server.indexOf("async function resolveFromGrant(");
    const body = server.slice(start, server.indexOf("\nfunction json(", start));
    expect(start, "resolveFromGrant finnes").toBeGreaterThan(0);
    expect(has(body, /routeBrake\(/), "server.ts: resolveFromGrant kaller routeBrake").toBe(true);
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
