import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import {
  CHAT_ACT_TIER, KnowledgeSearchTransport, MemorySearchTransport, SURFACE_TOOL_GRANTS, SURFACES, ToolManifestViolationError, assertManifestInvariants, buildToolManifest, firstWaveTools, homeAssistantTools,
  knowledgeToolDefinitions, memoryToolDefinitions, resolveModelToolSurface, type ToolDefinition, type ToolGateway
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";

/**
 * WP-SECFIX1 (F1-3, L3 c): en klasse B/C-handling som i transporten kaller en klasse D-handling via `gateway.execute` er klasse D i praksis - en suveren eier får ALLOW for klasse D uten godkjenningsobjekt, så den ytre bekreftelsen er
 * den eneste kontrollen. Slike definisjoner må erklære `nests_class_d: true` og kan aldri stå på en modellflate (`assertManifestInvariants`).
 *
 * Denne statiske vakten leser kildekoden til alle moduler (`modules/<modul>/src`, uten verktøygatewayens egne filer) og finner hvert `.execute(`-kall:
 *   1. et kall med LITERAL `tool_id`/`action` som peker på en klasse D-definisjon må stå i `NESTED_CLASS_D_SITES` (en gjennomgått fil med de ytre definisjonene som må bære `nests_class_d`),
 *   2. et kall med dynamisk mål (variabel `tool_id`/`action` eller et løst objekt) må stå i `DYNAMIC_TARGET_SITES` (en gjennomgått fil med begrunnelse),
 *   3. omvendt: hver definisjon med `nests_class_d` står i et register, og hver ytre definisjon i registeret bærer feltet.
 * Et nytt nøstet kall uten registrering gjør testen rød - da må en menneskelig gjennomgang avgjøre om den ytre handlingen nøster klasse D.
 */
const MODULES_DIR = fileURLToPath(new URL("../../../modules/", import.meta.url));

function productionDefinitions(): ToolDefinition[] {
  const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
  return firstWaveTools({}, {
    additionalTools: [
      ...homeAssistantTools({ invoke: async () => ({}) } as never),
      ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw))),
      ...ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, fakeGw)),
      ...governanceToolDefinitions(new GovernanceTransport({} as never)),
      ...situationsToolDefinitions(new SituationsTransport({} as never, {} as never)),
      ...memoryToolDefinitions(new MemorySearchTransport({} as never, {} as never)),
      ...knowledgeToolDefinitions(new KnowledgeSearchTransport({} as never)),
      ...tasksDelegateToolDefinitions(new TasksDelegateTransport({} as never, {} as never)),
      ...runRateToolDefinitions(new RunRateTransport({} as never))
    ]
  });
}

const defs = productionDefinitions();
const byKey = new Map(defs.map((d) => [`${d.tool_id}.${d.action}`, d]));

/** Gjennomgåtte filer med et nøstet kall til en klasse D-handling (literal mål). `outer` = definisjonene hvis transport gjør kallet - hver MÅ bære `nests_class_d: true`. */
interface NestedSite {
  /** Klasse B/C-definisjoner hvis transport gjør kallet: MÅ bære `nests_class_d: true` (og står dermed aldri på en modellflate). */
  readonly outer: readonly string[];
  /** Definisjoner som SELV er klasse D (kallet nøster D under D): MÅ være klasse D i registeret. */
  readonly outer_class_d: readonly string[];
  /** Navnerom i denne filen sin modul som ALDRI skal stå i handlingsnivået (kallet gjøres av en eier-/system-vei, ikke en modell-synlig definisjon). */
  readonly act_tier_free: readonly string[];
  readonly why: string;
}

/** Gjennomgåtte filer med et nøstet kall til en klasse D-handling (literalt mål). */
export const NESTED_CLASS_D_SITES: Readonly<Record<string, NestedSite>> = {
  "support/src/email-ingress.ts": {
    outer: ["support.reply"], outer_class_d: [], act_tier_free: [],
    why: "SupportEmailService.reply nøster email.send (klasse D); mottakeren må stå på saken (L3 b), og handlingen står aldri på en modellflate (L3 a/c)"
  },
  "executive/src/service.ts": {
    outer: [], outer_class_d: ["executive.activate_kill_switch", "executive.deactivate_kill_switch", "executive.enable_finance_kill_switch", "executive.disable_finance_kill_switch"], act_tier_free: ["executive"],
    why: "kontrollsenterets nødbrytere er selv klasse D (`critical()`) og gjennomslag til owner_controls/finance sine bryterne; executive står kun på lese-nivået, aldri i handlingsnivået"
  },
  "incidents/src/recovery.ts": {
    outer: [], outer_class_d: [], act_tier_free: ["incidents", "docker"],
    why: "gjenoppretting av en container (docker.redeploy_container, klasse D) kalles av incidents sin recovery-motor etter en hendelse, ikke av en modell-synlig definisjon; incidents er eier-eksklusivt og docker er utenfor handlingsnivået"
  }
};

interface DynamicSite { readonly act_tier_free: readonly string[]; readonly why: string }

/** Gjennomgåtte filer med et nøstet kall der målet er DYNAMISK (kan i prinsippet være klasse D). Hver har en begrunnelse for hvorfor den ytre veien ikke er en modell-synlig B/C-definisjon. Dette registeret er en MENNESKELIG gjennomgang (statisk analyse kan ikke avgjøre et dynamisk mål). */
export const DYNAMIC_TARGET_SITES: Readonly<Record<string, DynamicSite>> = {
  "comms/src/owner-actions.ts": { act_tier_free: ["comms"], why: "eierens bekreftede kommunikasjonshandlinger kjøres fra en eier-rute etter bekreftelse, ikke fra en modell-synlig definisjon; comms står ikke i handlingsnivået" },
  "connector-sdk/src/contract/real-transport.ts": { act_tier_free: [], why: "`real_transport`-broen er testrigg, bare nåbar via `@jarvis/connector-sdk/testing` (`testing-split.test.ts` holder produksjonskode unna): den kaller gatewayen utenfra som en ordinær klient med målet testkittet gir, og er ikke transport for noen ToolDefinition" },
  "executive/src/service.ts": { act_tier_free: ["executive"], why: "hjelperen `callRead(toolId, action)` leser kontrollsentrene (klasse A); executive står kun på lese-nivået" },
  "growth/src/write/executor.ts": { act_tier_free: [], why: "`executeGrowthWrite` kalles kun fra eierens rute i server.ts (journal, mål-autorisasjon, klasse D-kjede); handlingsnivåets growth-verktøy oppretter kun kommandoer/kampanjer og kaller ikke utføreren" },
  "incidents/src/cloud-execution.ts": { act_tier_free: ["incidents", "gce", "docker"], why: "skyutførelse (gce) kalles av incidents sin runbook-utfører, ikke av en modell-synlig definisjon; incidents er eier-eksklusivt" },
  "incidents/src/cloudflare-recovery.ts": { act_tier_free: ["incidents", "cloudflare"], why: "cloudflare-gjenoppretting kalles av incidents sin recovery-motor; incidents er eier-eksklusivt og cloudflare er utenfor handlingsnivået" },
  "incidents/src/infra-execution.ts": { act_tier_free: ["incidents", "docker"], why: "docker-utførelse kalles av incidents sin infrastruktur-utfører, ikke av en modell-synlig definisjon; incidents er eier-eksklusivt" },
  "incidents/src/recovery.ts": { act_tier_free: ["incidents", "docker"], why: "recovery-motoren velger start/stop av en container dynamisk (`recoveryAction`); incidents er eier-eksklusivt" },
  "knowledge/src/drive-source.ts": { act_tier_free: ["knowledge"], why: "kunnskapsinnlesing leser fra drive (list/les) fra en bakgrunnsjobb; knowledge står ikke i handlingsnivået" },
  "owner-controls/src/transport.ts": { act_tier_free: ["owner_controls"], why: "live-test av en connector (`definition.live_test`, lesing) fra eierens kontrollflate; owner_controls er eier-eksklusivt og står ikke i handlingsnivået" },
  "situations/src/service.ts": { act_tier_free: ["situations"], why: "varsel via telegram.notify (eierens egen kanal) og den autonome utførelsen av en eier-bundet autonomi-policy (`request.tool_id`); situations står ikke i handlingsnivået, og autonomi-binding kan aldri erklæres for pay/control/delete (WP-G4b K1)" },
  "telephony/src/owner-actions.ts": { act_tier_free: ["telephony"], why: "eierens telefonihandlinger (WP-JX5a) kjøres fra en eier-rute (`POST /telephony/action`) etter grant og step-up, ikke fra en modell-synlig definisjon; telephony står ikke i handlingsnivået" }
};

interface ExecuteCall { readonly file: string; readonly tool_id: string | null; readonly action: string | null }

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) {
      if (name === "node_modules" || name === "dist" || name === "test") continue;
      out.push(...sourceFiles(p));
    } else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** Balansert uttrekk av `{ ... }` fra og med posisjon `start` (peker på `{`). Tar hensyn til strenger, maler og kommentarer. */
function balancedObject(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\"" || ch === "'" || ch === "`") {
      const q = ch;
      for (i++; i < text.length && text[i] !== q; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (ch === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i + 2); if (i < 0) break; i++; continue; }
    if (ch === "{") depth++;
    if (ch === "}") { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return text.slice(start);
}

/** Alle `.execute(`-kall i en kildefil, med literalt mål der det finnes. Et kall der argumentet ikke er et objekt-literal, eller `tool_id`/`action` ikke er en streng-literal, er dynamisk (null). */
export function extractExecuteCalls(file: string, text: string): ExecuteCall[] {
  const calls: ExecuteCall[] = [];
  // kun kall på en ToolGateway-mottaker (`gateway.execute(`, `this.toolGateway.execute(` ...); `funnel.execute(`/`executor.execute(` er andre `execute`-metoder
  const re = /\b([A-Za-z_.]*[gG]ateway)\.execute\(\s*/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m[1] === "ToolGateway") continue; // typenavn i kommentarer/dokumentasjon
    const lineStart = text.lastIndexOf("\n", m.index) + 1;
    const before = text.slice(lineStart, m.index);
    if (/^\s*(\*|\/\/)/.test(before) || before.includes("//")) continue; // kommentar
    const after = m.index + m[0].length;
    if (text[after] !== "{") { calls.push({ file, tool_id: null, action: null }); continue; }
    const obj = balancedObject(text, after);
    // kun toppnivå-feltene: fjern nøstede objekter (parameters: {...}) før literal-søket
    let flat = "";
    let depth = 0;
    for (const ch of obj) {
      if (ch === "{") { depth++; if (depth > 1) continue; }
      if (ch === "}") { depth--; if (depth >= 1) continue; }
      if (depth <= 1) flat += ch;
    }
    const tool = /\btool_id:\s*"([a-z0-9_]+)"/.exec(flat)?.[1] ?? null;
    const action = /\baction:\s*"([a-z0-9_]+)"/.exec(flat)?.[1] ?? null;
    calls.push({ file, tool_id: tool, action });
  }
  return calls;
}

function scan(): { literalClassD: Map<string, Set<string>>; dynamic: Set<string>; all: ExecuteCall[] } {
  const all: ExecuteCall[] = [];
  for (const mod of readdirSync(MODULES_DIR)) {
    const src = join(MODULES_DIR, mod, "src");
    try { statSync(src); } catch { continue; }
    // verktøygatewayens egne filer er selve håndhevingen/adapterne - ikke et nøstet kall fra en transport
    if (mod === "tool-gateway") continue;
    for (const f of sourceFiles(src)) all.push(...extractExecuteCalls(relative(MODULES_DIR, f), readFileSync(f, "utf8")));
  }
  const literalClassD = new Map<string, Set<string>>();
  const dynamic = new Set<string>();
  for (const c of all) {
    if (c.tool_id === null || c.action === null) { dynamic.add(c.file); continue; }
    const target = byKey.get(`${c.tool_id}.${c.action}`);
    if (target?.capability_class === "D") {
      const set = literalClassD.get(c.file) ?? new Set<string>();
      set.add(`${c.tool_id}.${c.action}`);
      literalClassD.set(c.file, set);
    }
  }
  return { literalClassD, dynamic, all };
}

describe("F1-3: nøstede klasse D-kall er erklært og gjennomgått (statisk vakt)", () => {
  const scanned = scan();

  it("skanningen ser kildekoden: mange `.execute(`-kall, og det kjente nøstede `email.send` i support er funnet som literalt klasse D-mål", () => {
    expect(scanned.all.length).toBeGreaterThan(40);
    expect(scanned.literalClassD.get("support/src/email-ingress.ts")).toEqual(new Set(["email.send"]));
  });

  it("hvert literalt nøstet kall til en klasse D-handling står i NESTED_CLASS_D_SITES (ny uregistrert fil gir rødt)", () => {
    const unregistered = [...scanned.literalClassD.keys()].filter((f) => NESTED_CLASS_D_SITES[f] === undefined);
    expect(unregistered, "nye nøstede klasse D-kall: gjennomgå om den ytre handlingen kan stå på en modellflate, og registrer den").toEqual([]);
  });

  it("hvert dynamisk nøstet kall står i DYNAMIC_TARGET_SITES med en begrunnelse (ny uregistrert fil gir rødt)", () => {
    const unregistered = [...scanned.dynamic].filter((f) => DYNAMIC_TARGET_SITES[f] === undefined);
    expect(unregistered, "nye dynamiske nøstede kall: gjennomgå og registrer med begrunnelse").toEqual([]);
    for (const [file, site] of Object.entries(DYNAMIC_TARGET_SITES)) expect(site.why.length, file).toBeGreaterThan(30);
  });

  it("registrerte ytre definisjoner som selv er klasse D ER klasse D, og navnerom som er erklært utenfor handlingsnivået står IKKE i CHAT_ACT_TIER", () => {
    const actNamespaces = new Set(CHAT_ACT_TIER.map((g) => g.tool_id));
    for (const [file, site] of Object.entries(NESTED_CLASS_D_SITES)) {
      for (const key of site.outer_class_d) expect(byKey.get(key)?.capability_class, `${file}: ${key}`).toBe("D");
      for (const ns of site.act_tier_free) expect(actNamespaces.has(ns), `${file}: ${ns} står i handlingsnivået`).toBe(false);
    }
    for (const [file, site] of Object.entries(DYNAMIC_TARGET_SITES)) for (const ns of site.act_tier_free) expect(actNamespaces.has(ns), `${file}: ${ns} står i handlingsnivået`).toBe(false);
  });

  it("en NY nøstet-kall-linje gir rødt: ekstraktoren finner literalt og dynamisk mål i et utdrag", () => {
    const literal = extractExecuteCalls("x/src/a.ts", `await this.gateway.execute({ identity, tool_id: "email", action: "send", parameters: { to: x, tool_id: "slack" } });`);
    expect(literal).toEqual([{ file: "x/src/a.ts", tool_id: "email", action: "send" }]);
    const dynamic = extractExecuteCalls("x/src/b.ts", `await deps.gateway.execute({ identity, tool_id: toolId, action, parameters });`);
    expect(dynamic).toEqual([{ file: "x/src/b.ts", tool_id: null, action: null }]);
    const viaVariable = extractExecuteCalls("x/src/c.ts", `await gateway.execute(request);`);
    expect(viaVariable).toEqual([{ file: "x/src/c.ts", tool_id: null, action: null }]);
    expect(extractExecuteCalls("x/src/d.ts", `// gateway.execute({ tool_id: "email", action: "send" })`)).toEqual([]);
  });

  it("registrene har ingen foreldede filer (hver registrerte fil har fortsatt et slikt kall)", () => {
    for (const file of Object.keys(NESTED_CLASS_D_SITES)) expect(scanned.literalClassD.has(file), file).toBe(true);
    for (const file of Object.keys(DYNAMIC_TARGET_SITES)) expect(scanned.dynamic.has(file), file).toBe(true);
  });

  it("hver ytre definisjon i NESTED_CLASS_D_SITES finnes og bærer nests_class_d: true - og motsatt: hver definisjon med nests_class_d står i registeret", () => {
    const registered = new Set(Object.values(NESTED_CLASS_D_SITES).flatMap((s) => s.outer));
    for (const key of registered) {
      const def = byKey.get(key);
      expect(def, `${key} finnes ikke`).toBeDefined();
      expect(def?.nests_class_d, key).toBe(true);
    }
    const declared = defs.filter((d) => d.nests_class_d === true).map((d) => `${d.tool_id}.${d.action}`);
    for (const key of declared) expect(registered.has(key), `${key} bærer nests_class_d men står ikke i registeret`).toBe(true);
  });
});

describe("F1-3: ingen handling som nøster klasse D står på en modellflate", () => {
  const manifest = buildToolManifest(defs);

  it("support.reply er IKKE i chattens handlingsnivå og står på ingen flate", () => {
    expect(CHAT_ACT_TIER.some((g) => g.tool_id === "support" && g.action === "reply")).toBe(false);
    const entry = manifest.get("support.reply");
    expect(entry?.nests_class_d).toBe(true);
    expect(entry?.surfaces).toEqual([]);
    const surface = resolveModelToolSurface({ list: () => defs } as unknown as ToolGateway, { includeChatReadTier: true, includeChatActTier: true, includeChatDelegateTier: true });
    expect(surface.some((m) => m.tool_id === "support" && m.action === "reply")).toBe(false);
  });

  it("INGEN oppføring i handlingsnivået (eller på noen flate) har nests_class_d", () => {
    const actKeys = new Set(CHAT_ACT_TIER.map((g) => `${g.tool_id}.${g.action}`));
    for (const e of manifest.values()) {
      if (!e.nests_class_d) continue;
      expect(actKeys.has(e.key), `${e.key} i handlingsnivået`).toBe(false);
      expect(e.surfaces, `${e.key} på en flate`).toEqual([]);
    }
    for (const surface of SURFACES) for (const g of SURFACE_TOOL_GRANTS[surface]) expect(manifest.get(`${g.tool_id}.${g.action}`)?.nests_class_d ?? false, `${g.tool_id}.${g.action} på ${surface}`).toBe(false);
  });

  it("invarianten: en definisjon med nests_class_d som settes på handlingsnivået (eller en flate) avvises av assertManifestInvariants", () => {
    const tampered = new Map(manifest);
    const base = manifest.get("support.create_ticket")!;
    tampered.set("support.create_ticket", { ...base, nests_class_d: true });
    expect(() => assertManifestInvariants(tampered)).toThrow(ToolManifestViolationError);
    expect(() => assertManifestInvariants(tampered)).toThrow(/nøster en klasse D-handling/);
    expect(() => assertManifestInvariants(manifest)).not.toThrow();
  });
});
