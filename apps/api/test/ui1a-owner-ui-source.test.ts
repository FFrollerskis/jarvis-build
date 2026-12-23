import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FORBIDDEN_IDENTITY_BODY_KEYS } from "../src/http-guard.ts";
import { OWNER_UI_CATALOG_ENDPOINT, OWNER_UI_ENDPOINTS } from "../src/owner-ui/contract.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";
import { OWNER_IDENTITY, OWNER_SOURCE } from "./support/owner-ui-page.ts";

/**
 * WP-UI1 (UI1a), KILDE-delen av sidetestene for `apps/web/owner.html`: statiske vakter over sidens egen kode (ingen usikre skrivinger, ingen andre nettverks-API-er, den LUKKEDE endepunkt-allowlisten er nøyaktig serverens kontrakt, ingen
 * domene-/handlingstekst i siden, hemmelighetsvasken og enhetsbeviset er de samme som i kontrollsentrene) og den SERVERTE siden over ekte HTTP (nonce-CSP, eier-metaen, 503 uten eier-konfig, 404 uten flagget).
 * Atferden bevises i `ui1a-owner-ui-page.test.ts` (fake-DOM, skriptet server) og `ui1a-owner-ui-flow.test.ts` (samme side mot den ekte serveren og databasen).
 */
const scriptOf = (html: string): string => [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] as string).join("\n");
const markupOf = (html: string): string => html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "");
const OWNER_SCRIPT = scriptOf(OWNER_SOURCE);
const OWNER_MARKUP = markupOf(OWNER_SOURCE);
const CONTROL_SOURCE = readFileSync(fileURLToPath(new URL("../../web/control.html", import.meta.url)), "utf8");
const CONTROL_SCRIPT = scriptOf(CONTROL_SOURCE);
const ALLOWLIST_LINE = /^\s*const ENDPOINT_ALLOWLIST = new Set\(\[[^\]]*\]\);\s*$/m;
const FIXED_PATHS = [OWNER_UI_CATALOG_ENDPOINT, "/session/authorize", "/devices/register"];

describe("KILDE: ingen usikre skrivinger og ingen andre nettverkskanaler", () => {
  it("ingen innerHTML, document.write, eval, new Function, streng-timere eller javascript:-adresser", () => {
    const banned: Array<[string, RegExp]> = [
      ["innerHTML", /\binnerHTML\b/], ["outerHTML", /\bouterHTML\b/], ["insertAdjacentHTML", /insertAdjacentHTML/], ["document.write", /document\.write/], ["eval", /\beval\s*\(/], ["new Function", /new\s+Function\b/],
      ["Function(", /\bFunction\s*\(/], ["setTimeout med streng", /\bsetTimeout\s*\(\s*["'`]/], ["setInterval med streng", /\bsetInterval\s*\(\s*["'`]/], ["javascript:", /javascript:/i], ["srcdoc", /\.srcdoc\b/],
      ["createContextualFragment", /createContextualFragment/], ["DOMParser", /DOMParser/], ["importScripts", /importScripts/], ["dynamisk import", /\bimport\s*\(/]
    ];
    for (const [name, pattern] of banned) expect(pattern.test(OWNER_SOURCE), name).toBe(false);
  });

  it("ingen innebygde hendelsesattributter, ingen skjema-handling, ingen ekstern ressurs", () => {
    expect(/\son[a-z]+\s*=/i.test(OWNER_MARKUP)).toBe(false);
    expect(/\s(?:form)?action\s*=/i.test(OWNER_MARKUP)).toBe(false);
    expect(/<script[^>]+\ssrc\s*=/i.test(OWNER_SOURCE)).toBe(false);
    expect(/<link[^>]+rel\s*=\s*["']?stylesheet/i.test(OWNER_MARKUP)).toBe(false);
    expect(/<(?:iframe|object|embed|base|img|video|audio)\b/i.test(OWNER_MARKUP)).toBe(false);
    expect(/url\(\s*["']?https?:/i.test(OWNER_SOURCE)).toBe(false);
    const urls = OWNER_SOURCE.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
    // Det eneste: XML-navnerommet i det innebygde favicon-et (en data-adresse; ingen forespørsel).
    expect(urls.every((u) => u.startsWith("http://www.w3.org/2000/svg"))).toBe(true);
  });

  it("nøyaktig tre fetch-kall (innlogging, innrullering og den ene tidsbegrensede sendingen; utfordringen ligger i de delte skriptene) og ingen andre nettverks-API-er", () => {
    expect((OWNER_SCRIPT.match(/\bfetch\(/g) ?? []).length).toBe(3);
    const banned: Array<[string, RegExp]> = [
      ["XMLHttpRequest", /XMLHttpRequest/], ["WebSocket", /WebSocket/], ["EventSource", /EventSource/], ["sendBeacon", /sendBeacon/], ["postMessage", /postMessage/], ["window.open", /window\.open/], ["document.cookie", /document\.cookie/],
      ["sessionStorage", /sessionStorage/], ["serviceWorker", /serviceWorker/], ["location.href", /location\.href\s*=/], ["location.assign", /location\.(?:assign|replace)\s*\(/], ["BroadcastChannel", /BroadcastChannel/], ["clipboard", /clipboard/]
    ];
    for (const [name, pattern] of banned) expect(pattern.test(OWNER_SCRIPT), name).toBe(false);
  });

  it("lagring: kun enhets-id-en i localStorage; grantet og alt annet ligger kun i minnet", () => {
    const uses = [...OWNER_SCRIPT.matchAll(/localStorage\.(\w+)\(([^)]*)\)/g)].map((m) => `${m[1]}(${(m[2] as string).split(",")[0]})`);
    expect(uses.sort()).toEqual(['getItem("jarvis.deviceid")', 'setItem("jarvis.deviceid")']);
    expect(/indexedDB/.test(OWNER_SCRIPT)).toBe(false);
  });
});

describe("KILDE: den LUKKEDE endepunkt-allowlisten og ingen hardkodet domenekunnskap", () => {
  it("allowlisten i siden er NØYAKTIG serverens `OWNER_UI_ENDPOINTS` (samme rekkefølge, ingen ekstra)", () => {
    const line = ALLOWLIST_LINE.exec(OWNER_SCRIPT)?.[0] ?? "";
    expect(line.length).toBeGreaterThan(0);
    const listed = [...line.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
    expect(listed).toEqual([...OWNER_UI_ENDPOINTS]);
    expect(new Set(listed).size).toBe(listed.length);
    expect(OWNER_SCRIPT.match(/new Set\(\["\//g)?.length).toBe(1);
  });

  it("alle sti-literaler i siden står i allowlisten eller er en av de tre faste rutene (innlogging, innrullering, katalog)", () => {
    const literals = [...OWNER_SCRIPT.matchAll(/"(\/[A-Za-z0-9_/.-]*)"/g)].map((m) => m[1] as string);
    const allowed = new Set<string>([...OWNER_UI_ENDPOINTS, ...FIXED_PATHS]);
    for (const path of literals) expect(allowed.has(path), path).toBe(true);
    for (const path of FIXED_PATHS) expect(literals.includes(path), path).toBe(true);
  });

  it("ingen domene-, handlings-, klasse- eller step-up-kunnskap utenfor allowlisten (siden leser alt fra katalogen)", () => {
    const rest = OWNER_SCRIPT.replace(ALLOWLIST_LINE, "");
    const domainWords = /situations|subscri|abonnement|quiet|stilletid|tuning|assessment|simulat|feedback|læring|\/signals\/|home_assistant|door_open|water_leak|critical_bypass/i;
    expect(domainWords.test(rest)).toBe(false);
    // Risikoklassene finnes kun som verdier katalogen kan bære (A-D) og som standard «D» (fail closed): ingen handlings-id-er og ingen liste over hvilke handlinger som er klasse X.
    expect(/["']situations\.[a-z_.]+["']/.test(rest)).toBe(false);
    expect(/step_up\s*[:=]\s*true/.test(rest)).toBe(false);
  });

  it("de reserverte kroppsnavnene er NØYAKTIG serverens `FORBIDDEN_IDENTITY_BODY_KEYS` pluss `grant_token`", () => {
    const identityBlock = /const identity = \{([^}]*)\};/.exec(OWNER_SCRIPT)?.[1] ?? "";
    const identityKeys = [...identityBlock.matchAll(/\b([a-z_]+):/g)].map((m) => m[1] as string);
    const concat = /RESERVED_BODY_KEYS = Object\.keys\(identity\)\.concat\(\[([^\]]*)\]\)/.exec(OWNER_SCRIPT)?.[1] ?? "";
    const extra = [...concat.matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as string);
    const reserved = new Set([...identityKeys, ...extra]);
    const expected = new Set([...FORBIDDEN_IDENTITY_BODY_KEYS, "grant_token"]);
    expect([...reserved].sort()).toEqual([...expected].sort());
  });

  it("katalogruten er den eneste nye ruten siden kjenner (resten er de eksisterende enhets-/innloggingsrutene)", () => {
    expect(OWNER_SCRIPT.includes(`const CATALOG_ENDPOINT = "${OWNER_UI_CATALOG_ENDPOINT}";`)).toBe(true);
  });
});

describe("KILDE: samme hemmelighetsvask og samme enhetsbevis som kontrollsentrene (ingen egen variant)", () => {
  it("SECRET_LIKE-listen er tegn for tegn lik den i control.html", () => {
    const block = (script: string): string => /const SECRET_LIKE = \[([\s\S]*?)\n {2}\];/.exec(script)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
    expect(block(OWNER_SCRIPT).length).toBeGreaterThan(200);
    expect(block(OWNER_SCRIPT)).toBe(block(CONTROL_SCRIPT));
  });

  it("`/session/authorize` bærer nøyaktig de samme kroppsnøklene som i control.html (identitet fra metaen, aldri fra en katalog)", () => {
    const keysOf = (script: string): string[] => {
      const body = /fetch\("\/session\/authorize",\s*\{[\s\S]*?body:\s*JSON\.stringify\(\{([\s\S]*?)\}\)\s*\}\);/.exec(script)?.[1] ?? "";
      return [...body.matchAll(/\b([a-z_]+):/g)].map((m) => m[1] as string);
    };
    expect(keysOf(OWNER_SCRIPT)).toEqual(["channel", "person_id", "tenant_id", "device_id", "memory_space", "device_proof"]);
    expect(keysOf(OWNER_SCRIPT)).toEqual(keysOf(CONTROL_SCRIPT));
  });

  it("enhets-id-en lagres under samme nøkkel og med samme form som i control.html; eier-metaen leses, aldri hardkodes", () => {
    for (const script of [OWNER_SCRIPT, CONTROL_SCRIPT]) {
      expect(script.includes('localStorage.getItem("jarvis.deviceid")')).toBe(true);
      expect(script.includes('"web-" + randomUUID()')).toBe(true);
      expect(script.includes("JarvisDeviceKey.loadOrCreate()")).toBe(true);
      expect(script.includes('JarvisDeviceKey.signChallenge(privateKey, deviceId, "session")')).toBe(true);
    }
    expect(OWNER_SOURCE.includes("<!--JARVIS_OWNER_META-->")).toBe(true);
    expect(OWNER_SOURCE.includes("<!--JARVIS_DEVICE_KEY_SCRIPT-->")).toBe(true);
    // Ingen identitet (person eller tenant) står i kilden: hverken testens egne verdier eller en `person-`/`tenant-`-id i det hele tatt.
    expect(OWNER_SOURCE.includes(OWNER_IDENTITY.person_id) || OWNER_SOURCE.includes(OWNER_IDENTITY.tenant_id)).toBe(false);
    expect(/["'](person|tenant)-[a-z0-9-]+["']/.test(OWNER_SOURCE)).toBe(false);
  });

  it("innrulleringsbilletten fjernes fra adressen FØR innrulleringen sendes (replaceState står før submitEnrollment i den automatiske flyten)", () => {
    const flow = /tryAutoEnrollFromUrl\(\) \{([\s\S]*?)\}\)\(\);/.exec(OWNER_SCRIPT)?.[1] ?? "";
    expect(flow.indexOf("history.replaceState")).toBeGreaterThan(-1);
    expect(flow.indexOf("history.replaceState")).toBeLessThan(flow.indexOf("submitEnrollment"));
    expect(flow.includes("location.pathname + location.hash")).toBe(true);
  });
});

describe("KILDE: tilgjengelighet og struktur", () => {
  it("språk, tittel, hopp-lenke, landemerker, live-områder, dialog med navn og beskrivelse, redusert bevegelse, fokusring og mobilvisning", () => {
    expect(OWNER_SOURCE.includes('<html lang="no">')).toBe(true);
    expect(/<title>[^<]+<\/title>/.test(OWNER_SOURCE)).toBe(true);
    expect(OWNER_SOURCE.includes('<meta name="viewport" content="width=device-width, initial-scale=1">')).toBe(true);
    expect(OWNER_SOURCE.includes('<a class="skip" href="#main">')).toBe(true);
    expect(OWNER_SOURCE.includes('<main id="main" tabindex="-1">')).toBe(true);
    expect(OWNER_SOURCE.includes('<nav id="surface-nav" class="surface-nav" aria-label="Flater">')).toBe(true);
    expect(OWNER_SOURCE.includes('id="status" role="status" aria-live="polite"')).toBe(true);
    expect(OWNER_SOURCE.includes('id="lockdown" class="notice error hidden" role="alert"')).toBe(true);
    expect(OWNER_SOURCE.includes('<dialog id="confirm-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-desc">')).toBe(true);
    expect(OWNER_SOURCE.includes("prefers-reduced-motion")).toBe(true);
    expect(OWNER_SOURCE.includes(":focus-visible")).toBe(true);
    expect(OWNER_SOURCE.includes("max-width: 760px")).toBe(true);
    expect(OWNER_SOURCE.includes("<noscript>")).toBe(true);
  });

  it("risikomerkene har TEKST i tillegg til farge (aldri kun farge), og tabeller har kolonneoverskrifter med scope", () => {
    expect(OWNER_SCRIPT.includes('"krever signert enhet"')).toBe(true);
    expect(OWNER_SCRIPT.includes('"kan ikke angres"')).toBe(true);
    expect(OWNER_SCRIPT.includes('scope: "col"')).toBe(true);
    expect(OWNER_SCRIPT.includes("aria-label")).toBe(true);
  });
});

describe("DEN SERVERTE SIDEN over ekte HTTP (uten database)", () => {
  let withFlag: { url: string; close: () => Promise<void> };
  let withoutFlag: { url: string; close: () => Promise<void> };
  let withoutOwner: { url: string; close: () => Promise<void> };

  async function listen(deps: Record<string, unknown>): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createApiServer(deps as unknown as ApiDeps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
  }
  beforeAll(async () => {
    withFlag = await listen({ owner: OWNER_IDENTITY, ownerUi: { surfaces: [], inactive: [] } });
    withoutFlag = await listen({ owner: OWNER_IDENTITY });
    withoutOwner = await listen({ ownerUi: { surfaces: [], inactive: [] } });
  });
  afterAll(async () => { await withFlag?.close(); await withoutFlag?.close(); await withoutOwner?.close(); });

  it("GET /owner med flagget: 200, html, eier-metaen fra validert konfig, nonce på alle script og style, og de delte enhetsskriptene satt inn", async () => {
    const res = await fetch(`${withFlag.url}/owner`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toContain("text/html");
    const html = await res.text();
    const meta = /<meta name="jarvis-owner" content="([^"]*)">/.exec(html)?.[1];
    expect(JSON.parse((meta as string).replace(/&quot;/g, '"'))).toEqual(OWNER_IDENTITY);
    expect(html.includes("<!--JARVIS_OWNER_META-->")).toBe(false);
    expect(html.includes("<!--JARVIS_DEVICE_KEY_SCRIPT-->")).toBe(false);
    expect(html.includes("JarvisDeviceKey")).toBe(true);
    const nonce = /'nonce-([^']+)'/.exec(res.headers.get("content-security-policy") ?? "")?.[1] as string;
    expect(nonce.length).toBeGreaterThan(10);
    const tags = html.match(/<(?:script|style)\b[^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThanOrEqual(3);
    for (const tag of tags) expect(tag.includes(`nonce="${nonce}"`), tag).toBe(true);
  });

  it("sikkerhetsheadere: samme nonce-CSP (ingen unsafe-inline/eval), rammebeskyttelse, nosniff, no-referrer og ingen mellomlagring som /dashboard", async () => {
    const owner = await fetch(`${withFlag.url}/owner`);
    const dashboard = await fetch(`${withFlag.url}/dashboard`);
    const normal = (value: string | null): string => (value ?? "").replace(/nonce-[A-Za-z0-9+/=]+/g, "nonce-X");
    for (const header of ["content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy", "cache-control", "permissions-policy", "cross-origin-opener-policy", "cross-origin-resource-policy"]) {
      expect(normal(owner.headers.get(header)), header).toBe(normal(dashboard.headers.get(header)));
    }
    const csp = owner.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(owner.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(owner.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("uten eier-konfig svarer siden 503 owner_not_configured (aldri en stille standardidentitet)", async () => {
    const res = await fetch(`${withoutOwner.url}/owner`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("owner_not_configured");
  });

  it("uten flagget finnes siden ikke: 404 byte-lik en ukjent rute (ingen sporbar forskjell, ingen lekkasje om at flaten finnes)", async () => {
    const owner = await fetch(`${withoutFlag.url}/owner`);
    const unknown = await fetch(`${withoutFlag.url}/owner-finnes-ikke`);
    expect(owner.status).toBe(404);
    expect(unknown.status).toBe(404);
    const strip = (headers: Headers): Record<string, string> => { const out: Record<string, string> = {}; headers.forEach((v, k) => { if (k !== "date" && k !== "x-request-id") out[k] = v; }); return out; };
    expect(strip(owner.headers)).toEqual(strip(unknown.headers));
    const clean = (text: string): unknown => { const parsed = JSON.parse(text) as Record<string, unknown>; delete parsed["request_id"]; return parsed; };
    expect(clean(await owner.text())).toEqual(clean(await unknown.text()));
    const post = await fetch(`${withoutFlag.url}/owner/surfaces`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const postUnknown = await fetch(`${withoutFlag.url}/owner/finnes-ikke`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(post.status).toBe(postUnknown.status);
  });

  it("andre metoder mot /owner er ikke en skjult inngang: POST /owner er 404 også med flagget", async () => {
    const res = await fetch(`${withFlag.url}/owner`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(404);
  });
});
