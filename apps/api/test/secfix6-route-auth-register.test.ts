import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DAV_ROUTES } from "../src/personal-dav.ts";
import { FAMILY_ROUTES } from "../src/personal-routes.ts";
import { ROUTE_AUTH_VALUES, claimProblems, routeBlocks, type BlockFacts, type RouteAuth } from "./support/route-auth-ast.ts";

/**
 * WP-SECFIX6 (R8b) VAKT: hver skrive-rute i `config/security/kill-switch-routes.json` har nøyaktig én auth-klasse i `route_auth` (eier+step-up | eier | grant | anonym), og klassen stemmer med koden.
 *  - `route_auth` har nøyaktig de samme nøklene som `routes` (en ny rute uten klasse feller testen, og SECFIX4-vakten feller en ny rute uten registeroppføring).
 *  - `server.ts` og handlingsrutene i `personal-routes.ts`: rute-blokken analyseres med TypeScript-parseren (`support/route-auth-ast.ts`); påstanden må ha dekning i blokken, eller `route_auth_by` må si hvor kravet håndheves.
 *  - Tabellstyrte flater (visjon, situasjonssignaler, familie, DAV) leses fra tabellene og håndterermarkørene; det som er håndhevet i gateway/tjeneste/token står i `route_auth_by`.
 * Registeret er ikke en ny sannhet: det er en fortegnelse som tvinger en bevisst klassifisering, og som feller når koden blir svakere enn den.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
/** Kode uten hele kommentarlinjer og innlinje-blokkommentarer. */
const code = (rel: string): string => read(rel).split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");

interface Register { routes: Array<{ route: string; file: string; class: string }>; route_auth: Record<string, string>; route_auth_by: Record<string, string> }
const REGISTER = JSON.parse(read("config/security/kill-switch-routes.json")) as Register;
const AUTH = REGISTER.route_auth;
const BY = REGISTER.route_auth_by;
const claimOf = (route: string): RouteAuth => AUTH[route] as RouteAuth;
const pathOf = (route: string): string => route.slice(route.indexOf(" ") + 1);
const routesIn = (file: string): string[] => REGISTER.routes.filter((r) => r.file === file).map((r) => r.route);

describe("R8b register: form og dekning", () => {
  it("route_auth har nøyaktig de samme nøklene som routes, og hver verdi er en av de fire klassene", () => {
    expect(Object.keys(AUTH).sort()).toEqual(REGISTER.routes.map((r) => r.route).sort());
    for (const [route, value] of Object.entries(AUTH)) expect(ROUTE_AUTH_VALUES, route).toContain(value);
  });

  it("route_auth_by hører til en rute i registeret, er en ekte setning, og er påkrevd for hver anonym rute", () => {
    for (const [route, text] of Object.entries(BY)) {
      expect(AUTH[route], `${route} finnes ikke i route_auth`).toBeDefined();
      expect(text.length, `${route}: route_auth_by`).toBeGreaterThanOrEqual(20);
    }
    for (const [route, value] of Object.entries(AUTH)) if (value === "anonym") expect(BY[route], `${route}: anonym krever route_auth_by`).toBeDefined();
  });

  it("antall per klasse er festet (en endring er en bevisst omklassifisering)", () => {
    const counts: Record<string, number> = {};
    for (const value of Object.values(AUTH)) counts[value] = (counts[value] ?? 0) + 1;
    // WP-EV4: +1 eier (/evals/query) og +1 eier+step-up (/evals/mutate).
    // WP-CI1a: +`/owner/experience-ledger` (eier: kun lesing) og `.../forget` (eier+step-up).
    // WP-JX5a: +`/webhooks/telephony/events` (anonym: leverandørsignert) og `/telephony/action` (eier+step-up). Samlet: anonym 19, eier 38, eier+step-up 37.
    // WP-JX7a: +`/owner/knowledge-gaps` (eier: kun lesing) og `.../dismiss` (eier+step-up). Samlet: eier 39, eier+step-up 38.
    // WP-JX6a: +`/owner/identity-profile` (eier: kun lesing) og `.../write` (eier+step-up). Samlet: eier 40, eier+step-up 39.
    // WP-MCE1: +`/empire/tier` (eier: les og avstem) og `/empire/tier/change` (eier+step-up; klasse D i tjenesten). Samlet: eier 41, eier+step-up 40.
    // WP-CI1b: +`/owner/experience-ledger/correct` (eier+step-up). Samlet: eier+step-up 41.
    expect(counts).toEqual({ "anonym": 19, "grant": 49, "eier": 41, "eier+step-up": 41 });
  });
});

describe("R8b server.ts: påstanden har dekning i rute-blokken", () => {
  const routes = routesIn("apps/api/src/server.ts");
  const COMMS_WEBHOOKS = new Set(["POST /webhooks/comms/slack", "POST /webhooks/comms/meta", "POST /webhooks/comms/twilio", "POST /webhooks/comms/telnyx"]);
  const blocks = routeBlocks("apps/api/src/server.ts", read("apps/api/src/server.ts"), routes.map(pathOf), { requirePost: true });

  it("hver rute unntatt de fire kommunikasjons-webhookene har en blokk, og blokken stemmer med klassen", () => {
    const problems: string[] = [];
    for (const route of routes) {
      if (COMMS_WEBHOOKS.has(route)) continue;
      const facts = blocks.get(pathOf(route));
      if (facts === undefined) { problems.push(`${route}: fant ingen rute-blokk i server.ts`); continue; }
      problems.push(...claimProblems(route, claimOf(route), facts, BY[route]));
    }
    expect(problems).toEqual([]);
  });

  it("kommunikasjons-webhookene er anonyme (leverandørsignatur) og finnes i rutetabellen", () => {
    const text = code("apps/api/src/server.ts");
    for (const route of COMMS_WEBHOOKS) {
      expect(claimOf(route), route).toBe("anonym");
      expect(text, route).toContain(`"${pathOf(route)}"`);
    }
  });

  it("delte blokker (flere stier, én blokk) har route_auth_by for hver sti som ikke dekkes av blokken selv", () => {
    for (const [path, facts] of blocks) {
      if (facts.sharedBy <= 1) continue;
      const route = `POST ${path}`;
      const claim = claimOf(route);
      const coveredByBlock = claim === "grant" || (claim === "eier" && facts.owner) || (claim === "eier+step-up" && facts.owner && facts.stepUp);
      if (!coveredByBlock) expect(BY[route], `${route}: delt blokk uten dekning`).toBeDefined();
    }
  });

  it("/infra/resume: step-up står bare på handlingen resume (ikke pause og degrade), og kommer før varig endring", () => {
    const facts = blocks.get("/infra/resume") as BlockFacts;
    expect(facts.text).toMatch(/if \(action === "resume"\) \{\s*const resumeStepUp = stepUpDenial\(authed\.identity, "infra_resume"\);\s*if \(resumeStepUp\) return json\(res, 403/);
    expect(facts.text.indexOf("stepUpDenial(authed.identity")).toBeLessThan(facts.text.indexOf("resumeDurable"));
  });

  it("/tasks/submit: eier og step-up i blokken, eier først", () => {
    const facts = blocks.get("/tasks/submit") as BlockFacts;
    expect(facts.owner && facts.stepUp).toBe(true);
    expect(facts.text.indexOf("requireOwner(")).toBeGreaterThan(-1);
    expect(facts.text.indexOf("requireOwner(")).toBeLessThan(facts.text.indexOf("stepUpDenial("));
  });

  it("de innebygde eier-sammenligningene (/owner/business-tenants, /finance/actions) ser også på delegation_id", () => {
    for (const path of ["/owner/business-tenants", "/finance/actions"]) {
      const facts = blocks.get(path) as BlockFacts;
      expect(facts.owner, path).toBe(true);
      expect(facts.text, path).toMatch(/deps\.owner\.person_id[\s\S]*delegation_id !== undefined/);
    }
  });

  it("server.ts gir rutemodulene de EKTE eier- og step-up-portene (aldri en attrapp)", () => {
    const server = code("apps/api/src/server.ts");
    const forms = (name: string): string[] => [...server.matchAll(new RegExp(`\\b${name}\\s*:\\s*([^\\n]*)`, "g"))].map((match) => (match[1] ?? "").trim());
    expect([...new Set(forms("requireOwner"))]).toEqual(["(identity, subject) => requireOwner(res, deps, identity, subject),"]);
    expect([...new Set(forms("stepUp"))]).toEqual(["(identity, action) => stepUpDenial(identity, action),"]);
    expect(forms("requireOwner")).toHaveLength(12);
    expect(forms("stepUp")).toHaveLength(6);
    // `/personal/`-ruten får step-up-porten som kortform; den skal aldri overstyres med en egen funksjon.
    expect(server).not.toMatch(/\bstepUpDenial\s*:/);
    // Eierporten til kontrollsentrene, ledger-, meldings- og telefonirutene er alltid den ekte `deps.ownerGate`.
    const ownerGates = [...server.matchAll(/\bownerGate\s*:\s*([^,\n}]*)/g)].map((match) => (match[1] ?? "").trim());
    expect([...new Set(ownerGates)]).toEqual(["deps.ownerGate"]);
    expect(ownerGates).toHaveLength(4);
  });
});

describe("R8b analysen selv (syntetisk kode)", () => {
  const SRC = `
    async function route(req, res, deps, url) {
      if (req.method === "POST" && url.pathname === "/a") { const authed = await authedRequest(req, res, deps, []); if (!(await requireOwner(res, deps, authed.identity, { tool_id: "t", action: "a" }))) return; return stepUpDenial(authed.identity, "a"); }
      if (req.method === "POST" && url.pathname === "/b") { const authed = await authedRequest(req, res, deps, []); const gate = deps.ownerGate?.(authed.identity) === true; return gate; }
      if (req.method === "GET" && url.pathname === "/c") { return 1; }
      if (req.method === "POST" && (url.pathname === "/d" || url.pathname === "/e")) { await resolveFromGrant(deps, "t", res); }
      if (req.method === "POST" && url.pathname === "/f") { if (identity.person_id !== deps.owner.person_id || identity.delegation_id !== undefined) return 1; await authedRequest(req, res, deps, []); }
    }`;
  const facts = routeBlocks("x.ts", SRC, ["/a", "/b", "/c", "/d", "/e", "/f"], { requirePost: true });

  it("eier = requireOwner eller innebygd eier-sammenligning med delegation_id; ownerGate alene teller ikke", () => {
    expect(facts.get("/a")).toMatchObject({ owner: true, stepUp: true, grant: true, sharedBy: 1 });
    expect(facts.get("/b")).toMatchObject({ owner: false, stepUp: false, grant: true });
    expect(facts.get("/f")).toMatchObject({ owner: true, stepUp: false, grant: true });
  });

  it("en GET-blokk med samme sti telles ikke, og delte blokker oppdages", () => {
    expect(facts.has("/c")).toBe(false);
    expect(facts.get("/d")).toMatchObject({ sharedBy: 2, grant: true, owner: false });
    expect(facts.get("/e")?.line).toBe(facts.get("/d")?.line);
  });

  it("reglene feller svakere kode enn påstanden, og en for svak påstand", () => {
    const a = facts.get("/a") as BlockFacts;
    const b = facts.get("/b") as BlockFacts;
    const d = facts.get("/d") as BlockFacts;
    expect(claimProblems("R /a", "eier+step-up", a, undefined)).toEqual([]);
    expect(claimProblems("R /b", "eier", b, undefined)).toHaveLength(1); // ingen eierport og ingen forklaring
    expect(claimProblems("R /b", "eier", b, "håndheves i gatewayen for dette verktøyet")).toEqual([]);
    expect(claimProblems("R /b", "eier+step-up", b, "håndheves i gatewayen for dette verktøyet")).toHaveLength(1); // ingen step-up i blokken
    expect(claimProblems("R /a", "grant", a, undefined)).toHaveLength(1); // blokken krever eier: registeret er for svakt
    expect(claimProblems("R /d", "anonym", d, "signatur")).toHaveLength(2); // grant løses, og forklaringen er for kort
    expect(claimProblems("R /d", "grant", d, undefined)).toEqual([]);
  });
});

describe("R8b tabellstyrte flater", () => {
  const MAPPING: Record<string, RouteAuth> = { owner_read: "eier", owner_write: "eier+step-up", device: "grant" };
  const tableClaims = (file: string, prefix: string): Map<string, RouteAuth> => {
    const out = new Map<string, RouteAuth>();
    const re = new RegExp(`"(${prefix}[a-z/-]*)":\\s*\\{\\s*access:\\s*"(owner_read|owner_write|device)"`, "g");
    for (const m of code(file).matchAll(re)) out.set(`POST ${m[1] as string}`, MAPPING[m[2] as string] as RouteAuth);
    return out;
  };

  it("visjon: klassen følger access-tabellen (eier-lesing, eier+step-up for skriving, enhetsbundet grant), og håndtereren håndhever det", () => {
    const table = tableClaims("apps/api/src/vision-routes.ts", "/vision/");
    expect([...table.keys()].sort()).toEqual(routesIn("apps/api/src/vision-routes.ts").sort());
    for (const [route, claim] of table) expect(claimOf(route), route).toBe(claim);
    const text = code("apps/api/src/vision-routes.ts");
    expect(text).toMatch(/if \(spec\.access !== "device"\) \{\s*if \(!\(await h\.requireOwner\(identity, \{ tool_id: "vision", action: spec\.action \}\)\)\) return true;\s*if \(spec\.access === "owner_write"\) \{\s*const denial = ownerStepUpDenial\(identity\);/);
  });

  it("situasjonssignaler: klassen følger access-tabellen, og håndtereren krever eier for alle og step-up for skriving", () => {
    const table = tableClaims("apps/api/src/situation-signal-routes.ts", "/situations/signals/");
    expect([...table.keys()].sort()).toEqual(routesIn("apps/api/src/situation-signal-routes.ts").sort());
    for (const [route, claim] of table) expect(claimOf(route), route).toBe(claim);
    expect(code("apps/api/src/situation-signal-routes.ts")).toMatch(/if \(!\(await h\.requireOwner\(identity, \{ tool_id: "situations", action: spec\.action \}\)\)\) return true;\s*if \(spec\.access === "owner_write"\) \{\s*const denial = ownerStepUpDenial\(identity\);/);
  });

  it("tool-ledger: eierporten i ruten, og step-up klassebevisst i avgjørelsen (begge rutene står som eier, resolve med step-up)", () => {
    expect(claimOf("POST /tool-ledger/queue")).toBe("eier");
    expect(claimOf("POST /tool-ledger/resolve")).toBe("eier+step-up");
    expect(BY["POST /tool-ledger/resolve"]).toBeDefined();
    expect(code("apps/api/src/tool-ledger-routes.ts")).toMatch(/if \(!\(await h\.requireOwner\(identity, \{ tool_id: "tool_ledger", action: spec\.action \}\)\)\) return true;/);
    expect(code("modules/tool-gateway/src/ledger-reconcile.ts")).toMatch(/needsStepUp\(capabilityClass\) \? ownerStepUpDenial\(identity\) : undefined/);
  });

  it("familie: klassen følger FAMILY_ROUTES (ownerOnly = eier, stepUp always = med step-up, ellers grant), og porten krever ikke-delegert eier", () => {
    const familyRoutes = routesIn("apps/api/src/personal-routes.ts").filter((r) => pathOf(r).startsWith("/personal/family/"));
    expect(familyRoutes.map(pathOf).sort()).toEqual(Object.keys(FAMILY_ROUTES).sort());
    for (const [path, spec] of Object.entries(FAMILY_ROUTES)) {
      const expected: RouteAuth = spec.ownerOnly === true ? (spec.stepUp === "always" ? "eier+step-up" : "eier") : "grant";
      expect(claimOf(`POST ${path}`), path).toBe(expected);
    }
    expect(code("apps/api/src/personal-routes.ts")).toMatch(/if \(route\.ownerOnly && \(identity\.person_id !== family\.ownerPersonId \|\| identity\.delegation_id !== undefined\)\)/);
  });

  it("handlingsrutene (/personal/actions/*): blokken stemmer med klassen", () => {
    const routes = routesIn("apps/api/src/personal-routes.ts").filter((r) => pathOf(r).startsWith("/personal/actions/"));
    const blocks = routeBlocks("apps/api/src/personal-routes.ts", read("apps/api/src/personal-routes.ts"), routes.map(pathOf), { requirePost: false });
    expect(routes).toHaveLength(5);
    const problems: string[] = [];
    for (const route of routes) {
      const facts = blocks.get(pathOf(route));
      if (facts === undefined) problems.push(`${route}: ingen blokk`);
      else problems.push(...claimProblems(route, claimOf(route), facts, BY[route]));
    }
    expect(problems).toEqual([]);
  });

  it("DAV: alle rutene krever eier, og skriving krever step-up (klassen følger `mutation`)", () => {
    const davRoutes = routesIn("apps/api/src/personal-dav.ts");
    expect(davRoutes.map(pathOf).sort()).toEqual(Object.keys(DAV_ROUTES).sort());
    for (const [path, spec] of Object.entries(DAV_ROUTES)) expect(claimOf(`POST ${path}`), path).toBe(spec.mutation ? "eier+step-up" : "eier");
    const text = code("apps/api/src/personal-dav.ts");
    expect(text).toMatch(/if \(!\(await ctx\.requireOwner\(identity, \{ tool_id: "personal", action: `dav_/);
    expect(text).toMatch(/if \(route\.mutation\) \{\s*const stepUp = ctx\.stepUpDenial\(identity, `personal_dav_/);
  });

  it("helse-inntak og økonomi-lesing: grant som tjenesten avgrenser til personens egne data (helse krever i tillegg signert enhetsøkt)", () => {
    for (const route of ["POST /personal/health/ingest", "POST /personal/finance/read"]) {
      expect(claimOf(route), route).toBe("grant");
      expect(BY[route], route).toBeDefined();
    }
    expect(code("apps/api/src/personal-routes.ts")).toContain("const denial = healthIntakeDenial(authed.identity);");
  });
});

describe("R8b øvrige moduler: markører i koden", () => {
  it("/owner/experience-ledger: eier for lesing; rettelse og glemming har i tillegg step-up, og eierporten kommer først", () => {
    expect(claimOf("POST /owner/experience-ledger")).toBe("eier");
    expect(claimOf("POST /owner/experience-ledger/correct")).toBe("eier+step-up");
    expect(claimOf("POST /owner/experience-ledger/forget")).toBe("eier+step-up");
    const text = code("apps/api/src/experience-ledger-routes.ts");
    expect(text).toMatch(/if \(!\(await h\.requireOwner\(identity, \{ tool_id: EXPERIENCE_LEDGER_TOOL_ID, action: label \}\)\)\) return true;/);
    expect(text).toMatch(/if \(correcting\) \{\s*const stepUp = h\.stepUp\(identity, "experience_ledger_correct"\);/);
    expect(text).toMatch(/if \(forgetting\) \{\s*const stepUp = h\.stepUp\(identity, "experience_ledger_forget"\);/);
    expect(text.indexOf("h.requireOwner(identity")).toBeLessThan(text.indexOf("h.stepUp(identity"));
    // Hver skriving har sin EGEN step-up foran sin egen tjenestekall.
    for (const [action, call] of [["correct", "deps.correct("], ["forget", "deps.forget("]] as const) {
      const stepUpAt = text.indexOf(`h.stepUp(identity, "experience_ledger_${action}")`);
      expect(stepUpAt, action).toBeGreaterThan(-1);
      expect(stepUpAt, action).toBeLessThan(text.indexOf(call));
    }
  });

  it("/owner/identity-profile: eier for lesing; skriving har i tillegg step-up, og eierporten kommer først", () => {
    expect(claimOf("POST /owner/identity-profile")).toBe("eier");
    expect(claimOf("POST /owner/identity-profile/write")).toBe("eier+step-up");
    const text = code("apps/api/src/identity-profile-routes.ts");
    expect(text).toMatch(/if \(!\(await h\.requireOwner\(identity, \{ tool_id: IDENTITY_PROFILE_TOOL_ID, action: label \}\)\)\) return true;/);
    expect(text).toMatch(/if \(writing\) \{\s*const stepUp = h\.stepUp\(identity, `identity_profile_\$\{label\}`\);/);
    expect(text.indexOf("h.requireOwner(identity")).toBeLessThan(text.indexOf("h.stepUp(identity"));
    expect(text.indexOf("h.stepUp(identity")).toBeLessThan(text.indexOf("deps.save("));
    expect(text.indexOf("h.stepUp(identity")).toBeLessThan(text.indexOf("deps.rollback("));
  });

  it("/empire/tier: eier for les og avstem; endring har i tillegg step-up, eierporten kommer først og tjenesten kalles sist", () => {
    expect(claimOf("POST /empire/tier")).toBe("eier");
    expect(claimOf("POST /empire/tier/change")).toBe("eier+step-up");
    const text = code("apps/api/src/empire-routes.ts");
    expect(text).toMatch(/if \(!\(await h\.requireOwner\(identity, \{ tool_id: EMPIRE_TOOL_ID, action \}\)\)\) return true;/);
    expect(text).toMatch(/const stepUp = h\.stepUp\(identity, EMPIRE_SET_TIER_ACTION\);/);
    expect(text.indexOf("h.requireOwner(identity")).toBeLessThan(text.indexOf("h.stepUp(identity"));
    expect(text.indexOf("h.stepUp(identity")).toBeLessThan(text.indexOf("deps.change("));
    expect(code("apps/api/src/empire-tier-service.ts")).toMatch(/const stepUp = ownerStepUpDenial\(identity\);/);
  });

  it("/owner/memory-data: eier og step-up for alle handlinger", () => {
    expect(claimOf("POST /owner/memory-data")).toBe("eier+step-up");
    expect(code("apps/api/src/memory-data-routes.ts")).toMatch(/if \(!\(await h\.requireOwner\(identity, \{ tool_id: MEMORY_DATA_TOOL_ID, action: label \}\)\)\) return true;\s*const stepUp = h\.stepUp\(identity, `memory_data_\$\{label\}`\);/);
  });

  it("/owner/identity-links: eier for alle handlinger, step-up for link og revoke", () => {
    expect(claimOf("POST /owner/identity-links")).toBe("eier+step-up");
    const text = code("apps/api/src/oidc-routes.ts");
    expect(text).toMatch(/if \(!\(await h\.requireOwner\(identity, \{ tool_id: "idp_links", action \}\)\)\) return;/);
    expect(text.match(/ownerStepUpDenial\(identity\)/g)?.length).toBe(2);
  });

  it("/recovery/*: anonyme (token), og start med grant krever step-up", () => {
    for (const route of ["POST /recovery/request", "POST /recovery/confirm", "POST /recovery/cancel", "POST /recovery/contact/cancel"]) expect(claimOf(route), route).toBe("anonym");
    expect(code("apps/api/src/recovery-routes.ts")).toMatch(/if \(stepUpDenial\(subject, "recovery_start"\) !== undefined\)/);
  });

  it("/session/switch-org: grant uten eierport (kun egne medlemskap)", () => {
    expect(claimOf("POST /session/switch-org")).toBe("grant");
    expect(code("apps/api/src/org-session-routes.ts")).not.toMatch(/requireOwner|ownerGate/);
  });

  it("de fire enhets-/sesjonsrutene er anonyme og har ingen eierport eller grant-oppløsning i blokken", () => {
    const blocks = routeBlocks("apps/api/src/server.ts", read("apps/api/src/server.ts"), ["/session/authorize", "/voice/session/authorize", "/devices/challenge", "/devices/register"], { requirePost: true });
    for (const [path, facts] of blocks) {
      expect(claimOf(`POST ${path}`), path).toBe("anonym");
      expect(facts.grant || facts.owner, path).toBe(false);
    }
    expect(blocks.size).toBe(4);
  });
});
