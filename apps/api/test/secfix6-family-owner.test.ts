import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { FamilyService } from "@jarvis/context";
import type { IdentityContext } from "@jarvis/contracts";
import { FAMILY_ROUTES, handlePersonalRoute, type PersonalRouteContext } from "../src/personal-routes.ts";

/**
 * WP-SECFIX6 (R13): familie-rutenes eier-port krever at identiteten ikke er delegert, akkurat som policy og gateway (`delegation_id === undefined`), og `delegation_id` følger med aktøren til tjenesten.
 *  A. Ruter med `ownerOnly` (oppsett og topologi) avviser en delegert identitet med eierens person-id uten å røre tjenesten.
 *  B. Aktøren tjenesten får bærer `delegation_id` når identiteten har det, og har ingen slik nøkkel ellers.
 *  C. Kildevakt: en eier-port som sammenligner `person_id` med eieren uten `delegation_id` i samme uttrykk må stå på den navngitte listen under (en ny port uten delegasjonskrav feiler).
 */
const OWNER_ID = "p-owner";
const base: IdentityContext = { person_id: OWNER_ID, tenant_id: "t-circle", memory_space_id: "shared", session_id: "s-1", device_id: "d-1", channel: "api", auth_strength: "signed" };
const delegated: IdentityContext = { ...base, delegation_id: "deleg-1" };

const METHODS = ["bootstrapOwner", "topology", "getCircle", "invite", "grantShare"] as const;

interface Harness { ctx: PersonalRouteContext; calls: string[]; responses: Array<{ status: number; body: Record<string, unknown> }>; service: Record<string, ReturnType<typeof vi.fn>> }

function harness(path: string, identity: IdentityContext, body: Record<string, unknown> = {}): Harness {
  const calls: string[] = [];
  const responses: Harness["responses"] = [];
  const service: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const name of METHODS) service[name] = vi.fn(async () => { calls.push(name); return { ok: name }; });
  const ctx: PersonalRouteContext = {
    req: { method: "POST" } as never, res: {} as never, url: new URL(`/personal/family/${path}`, "http://localhost"),
    deps: { family: { service: service as unknown as FamilyService, ownerPersonId: OWNER_ID } },
    authed: async () => { calls.push("authed"); return { identity, body }; },
    requireOwner: async () => { throw new Error("familie-rutene bruker aldri requireOwner"); },
    stepUpDenial: () => { calls.push("stepUp"); return undefined; },
    json: (status, b) => { responses.push({ status, body: b as Record<string, unknown> }); }, requestId: () => "req-1",
    fieldString: (b, k) => { const v = b[k]; if (typeof v !== "string" || v.length === 0) throw new Error(`malformed:${k}`); return v; },
    fieldOptionalString: (b, k) => (typeof b[k] === "string" ? (b[k] as string) : undefined),
    fieldRecord: (b, k) => b[k] as Record<string, unknown>,
    fieldOptionalNumber: (b, k) => (typeof b[k] === "number" ? (b[k] as number) : undefined),
    domainFailure: (status, code) => { responses.push({ status, body: { error: code, generic: true } }); }
  };
  return { ctx, calls, responses, service };
}

describe("A: eier-kun-rutene avviser en delegert identitet", () => {
  it("rutene med `ownerOnly` er nøyaktig oppsett og topologi", () => {
    expect(Object.entries(FAMILY_ROUTES).filter(([, r]) => r.ownerOnly === true).map(([p]) => p).sort()).toEqual(["/personal/family/bootstrap", "/personal/family/topology"]);
  });

  it.each([["bootstrap", { data_tenant_id: "t-own" }], ["topology", {}]] as const)("%s: delegert identitet med eierens person-id gir 403 `owner_required`, og tjenesten og step-up røres ikke", async (path, body) => {
    const h = harness(path, delegated, body as Record<string, unknown>);
    expect(await handlePersonalRoute(h.ctx)).toBe(true);
    expect(h.responses).toEqual([{ status: 403, body: { error: "family_rejected", reason: "owner_required", request_id: "req-1" } }]);
    expect(h.calls).toEqual(["authed"]);
  });

  it.each([["bootstrap", { data_tenant_id: "t-own" }, ["authed", "stepUp", "bootstrapOwner"]], ["topology", {}, ["authed", "topology"]]] as const)("%s: den ikke-delegerte eieren slipper fortsatt gjennom", async (path, body, order) => {
    const h = harness(path, base, body as Record<string, unknown>);
    expect(await handlePersonalRoute(h.ctx)).toBe(true);
    expect(h.responses.map((r) => r.status)).toEqual([200]);
    expect(h.calls).toEqual([...order]);
  });
});

describe("B: aktøren bærer delegasjonen", () => {
  it("`delegation_id` følger med til tjenesten når identiteten har den, og finnes ikke som nøkkel ellers", async () => {
    const withDelegation = harness("circle", delegated);
    await handlePersonalRoute(withDelegation.ctx);
    const actor = withDelegation.service["getCircle"]!.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(actor["delegation_id"]).toBe("deleg-1");
    const plain = harness("circle", { ...base, person_id: "p-adult" });
    await handlePersonalRoute(plain.ctx);
    const plainActor = plain.service["getCircle"]!.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("delegation_id" in plainActor).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// C: kildevakt
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function productionSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
    }
  };
  for (const top of ["apps", "modules", "packages"]) {
    for (const pkg of readdirSync(join(ROOT, top))) {
      const src = join(ROOT, top, pkg, "src");
      try { if (statSync(src).isDirectory()) walk(src); } catch { /* ingen src */ }
    }
  }
  return out.sort();
}

const SUBJECT = String.raw`\b(?:identity|actor|id)\.person_id`;
const OWNERISH = String.raw`[\w.$?!()]*[oO]wner[\w.$?!()]*`;
const FORWARD = new RegExp(`${SUBJECT}\\s*(?:===|!==)\\s*${OWNERISH}`);
const REVERSE = new RegExp(`${OWNERISH}\\s*(?:===|!==)\\s*${SUBJECT}`);

/**
 * Sammenligninger av en identitets `person_id` mot en eier uten `delegation_id` i de fem linjene de står i, og hvorfor hver er akseptert. Familie-flaten (rute og tjeneste) står IKKE her: den kreves ikke-delegert.
 * Oppføringene under er ikke eier-porter for forespørsler (bakgrunnskilde, oppgavens eget eierskap) eller er latente og følges opp separat (ingen produksjonssti setter `delegation_id` på en grant-identitet i dag):
 * `DEFERRED` = ikke endret i WP-SECFIX6.
 */
const ACCEPTED: ReadonlyArray<{ file: string; snippet: string; why: string }> = [
  { file: "apps/api/src/main.ts", snippet: "schedulerSource(pool, (id) => id.person_id === owner.owner_person_id", why: "bakgrunnskilde for planlagte kjøringer: identitetene bygges av lagrede oppgaverader, ikke av et forespørselsgrant" },
  { file: "modules/tasks/src/task-service.ts", snippet: "if (contract.owner_person_id !== identity.person_id)", why: "oppgavekontraktens eier mot kalleren (eierskap til egen kontrakt), ikke en eier-port; delegert innsending avvises tidligere i `submit` (R9)" },
  { file: "modules/self-modification/src/service.ts", snippet: "if (identity.person_id !== this.deps.ownerPersonId)", why: "DEFERRED: tjenestens egen eier-sjekk; nås kun via eier-ruter og verktøy med eier-port, og ingen produksjonssti setter `delegation_id` på en grant-identitet" },
  { file: "modules/situations/src/service.ts", snippet: "identity.person_id !== this.recoveryAuthority.owner_person_id", why: "DEFERRED: gjenopprettingsautoritet i situasjonsmotoren; samme begrunnelse som over" },
  { file: "modules/situations/src/subscriptions.ts", snippet: "actor.person_id !== this.authority.owner_person_id", why: "DEFERRED: aktør-typen bærer bare `person_id`; samme begrunnelse som over" },
  { file: "modules/situations/src/tuning.ts", snippet: "actor.person_id !== this.authority.owner_person_id", why: "DEFERRED: aktør-typen bærer bare `person_id`; samme begrunnelse som over" }
];

describe("C: eier-porter som sammenligner `person_id` uten `delegation_id`", () => {
  const found: Array<{ file: string; line: string; delegated: boolean }> = [];
  for (const path of productionSources()) {
    const lines = readFileSync(path, "utf8").split("\n");
    lines.forEach((text, i) => {
      if (!(FORWARD.test(text) || REVERSE.test(text))) return;
      found.push({ file: relative(ROOT, path), line: text.trim(), delegated: /delegation_id/.test(lines.slice(i, i + 5).join("\n")) });
    });
  }

  it("hver sammenligning har `delegation_id` i uttrykket eller står på den navngitte listen", () => {
    const unexplained = found.filter((f) => !f.delegated && !ACCEPTED.some((a) => a.file === f.file && f.line.includes(a.snippet)));
    expect(unexplained.map((f) => `${f.file}: ${f.line}`), "ny eier-port uten delegasjonskrav: krev `delegation_id === undefined`, eller begrunn på listen").toEqual([]);
  });

  it("ingen død oppføring på listen, og alle har en begrunnelse", () => {
    for (const a of ACCEPTED) {
      expect(found.filter((f) => f.file === a.file && f.line.includes(a.snippet) && !f.delegated).length, `${a.file}: ${a.snippet}`).toBe(1);
      expect(a.why.length, a.file).toBeGreaterThan(30);
    }
  });

  it("familie-flaten (rute og tjeneste) krever `delegation_id` der den sammenligner mot eieren", () => {
    const family = found.filter((f) => f.file === "apps/api/src/personal-routes.ts" || f.file.startsWith("modules/context/src/family/"));
    expect(family.length).toBeGreaterThanOrEqual(2);
    for (const f of family) expect(f.delegated, `${f.file}: ${f.line}`).toBe(true);
  });
});
