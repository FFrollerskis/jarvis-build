import { describe, expect, it } from "vitest";
import type { ConnectionsMode, OrgLifecycleState, OrgOwnershipRelation, SweepExclusionCode, SweepFanoutSpec } from "@jarvis/contracts";
import { ORG_LIFECYCLE_STATES, SWEEP_AUDIENCES, SWEEP_CREDENTIALS, SWEEP_EXCLUSION_CODES, SWEEP_IDENTITIES } from "@jarvis/contracts";
import {
  CONNECTION_FACTS_NOT_READ, SWEEP_REGISTRY, connectionFactsNeeded, decideSweepTarget,
  type OrgFacts, type OrgProfileFacts, type SweepConnectionFacts, type SweepDecision, type SweepDecisionEnv
} from "../src/index.ts";

/**
 * WP-MC9 del a (A4, A7): AVGJØRELSESTABELLEN, hver celle. Ren funksjon uten I/O. Tre lag: (1) håndskrevne rader som leser som ordren (V1-V4), (2) et uavhengig fasit-orakel over HELE kryssproduktet (spesifikasjon x eierskap x tilkoblingsfakta x
 * MC6a-modus), skrevet som en lineær beslutningsliste i testen og ikke som en kopi av implementasjonens struktur, og (3) invarianter (åpne rader, fail closed, frosne svar).
 */
type DecisionSpec = Pick<SweepFanoutSpec, "identity" | "audience" | "uses_model" | "credentials" | "connector_ids">;

const INTERNAL: DecisionSpec = { identity: "none", audience: "org_internal", uses_model: false, credentials: "none", connector_ids: [] };
const spec = (overrides: Partial<DecisionSpec> = {}): DecisionSpec => ({ ...INTERNAL, ...overrides });
const GLOBAL_CRED: Pick<DecisionSpec, "credentials" | "connector_ids"> = { credentials: "owner_global", connector_ids: ["stripe"] };
const PER_ORG: Pick<DecisionSpec, "credentials" | "connector_ids"> = { credentials: "per_org", connector_ids: ["stripe"] };

const off: SweepDecisionEnv = { connections_mode: "off" };
const observe: SweepDecisionEnv = { connections_mode: "observe" };
const enforce: SweepDecisionEnv = { connections_mode: "enforce" };

const owned = (lifecycle: OrgLifecycleState = "active"): OrgFacts => ({ tenant_kind: "business", profile: { ownership_relation: "owner_controlled", lifecycle_state: lifecycle }, external_in_owner_tenants: false });
const external = (lifecycle: OrgLifecycleState = "active"): OrgFacts => ({ tenant_kind: "business", profile: { ownership_relation: "external", lifecycle_state: lifecycle }, external_in_owner_tenants: false });
const noProfile: OrgFacts = { tenant_kind: "business", profile: null, external_in_owner_tenants: false };
const personal: OrgFacts = { tenant_kind: "other", profile: null, external_in_owner_tenants: false };
/** F2: en personlig tenant som likevel har en profilrad (inkonsistente data: ingen kjent vei lager den, men databasen hindrer den ikke). */
const personalOwned = (lifecycle: OrgLifecycleState = "active"): OrgFacts => ({ tenant_kind: "other", profile: { ownership_relation: "owner_controlled", lifecycle_state: lifecycle }, external_in_owner_tenants: false });
const personalExternal = (lifecycle: OrgLifecycleState = "active"): OrgFacts => ({ tenant_kind: "other", profile: { ownership_relation: "external", lifecycle_state: lifecycle }, external_in_owner_tenants: false });
const personalWithRelation = (relation: string): OrgFacts => ({ tenant_kind: "other", profile: { ownership_relation: relation as unknown as OrgOwnershipRelation, lifecycle_state: "active" }, external_in_owner_tenants: false });

const NOT_READ = CONNECTION_FACTS_NOT_READ;
const LEGACY: SweepConnectionFacts = { kind: "legacy" };
const ALLOW: SweepConnectionFacts = { kind: "allow" };
const DENY: SweepConnectionFacts = { kind: "deny", code: "connection_revoked" };

const include: SweepDecision = { kind: "include" };
const exclude = (code: SweepExclusionCode): SweepDecision => ({ kind: "exclude", code });
const unavailable: SweepDecision = { kind: "unavailable", code: "org_facts_unavailable" };

describe("WP-MC9 avgjørelse: faktaene mangler (fail closed)", () => {
  it("null-fakta er `unavailable` for ethvert sveip og enhver modus: aldri en ekskludering og aldri en stille ta-med", () => {
    for (const s of [INTERNAL, spec({ identity: "owner" }), spec(GLOBAL_CRED), spec(PER_ORG)]) {
      for (const env of [off, observe, enforce]) {
        expect(decideSweepTarget(s, null, NOT_READ, env)).toEqual(unavailable);
        expect(decideSweepTarget(s, null, ALLOW, env)).toEqual(unavailable);
      }
    }
  });
});

describe("WP-MC9 avgjørelse: PCF-3-02, en ekstern org i owner_tenants (A6)", () => {
  it("ekskluderes fra ALLE sveip, uansett eierskap, art og tilkoblingsfakta", () => {
    for (const base of [owned(), external(), noProfile, personal, personalOwned(), personalExternal()]) {
      for (const s of [INTERNAL, spec({ identity: "owner" }), spec(GLOBAL_CRED), spec(PER_ORG), spec({ uses_model: true })]) {
        expect(decideSweepTarget(s, { ...base, external_in_owner_tenants: true }, ALLOW, enforce)).toEqual(exclude("external_tenant_in_owner_tenants"));
        expect(decideSweepTarget(s, { ...base, external_in_owner_tenants: true }, NOT_READ, off)).toEqual(exclude("external_tenant_in_owner_tenants"));
      }
    }
  });
});

describe("WP-MC9 avgjørelse (a): tenant som ikke er business (personlig tenant) uten profilrad eller med `owner_controlled` er uendret", () => {
  const specs = [INTERNAL, spec({ identity: "owner", audience: "owner" }), spec({ uses_model: true }), spec(GLOBAL_CRED), spec(PER_ORG), spec({ identity: "system", ...GLOBAL_CRED })];

  it("uten profilrad tas den med for ethvert sveip, også de eier-bundne, modell- og credential-sveipene, og uansett MC6a-modus og tilkoblingsfakta", () => {
    for (const s of specs) {
      for (const env of [off, observe, enforce]) {
        for (const connections of [NOT_READ, LEGACY, ALLOW, DENY]) expect(decideSweepTarget(s, personal, connections, env)).toEqual(include);
      }
    }
  });

  it("F2: med en NØYAKTIG `owner_controlled` profilrad er den like uendret og får ALDRI V3: connector_ids og MC6a på endrer ingenting, uansett tilkoblingsfakta (også ikke-lest og avslag) og livssyklus", () => {
    for (const lifecycle of ORG_LIFECYCLE_STATES) {
      for (const s of specs) {
        for (const env of [off, observe, enforce]) {
          for (const connections of [NOT_READ, LEGACY, ALLOW, DENY]) expect(decideSweepTarget(s, personalOwned(lifecycle), connections, env), lifecycle).toEqual(include);
        }
      }
    }
    // kontrasten: samme sveip, samme tilkoblingsfakta, men en business-tenant får V3
    expect(decideSweepTarget(spec(GLOBAL_CRED), owned(), DENY, enforce)).toEqual(exclude("connection_not_usable"));
    expect(decideSweepTarget(spec(GLOBAL_CRED), owned(), NOT_READ, enforce)).toEqual(unavailable);
    expect(decideSweepTarget(spec(GLOBAL_CRED), personalOwned(), DENY, enforce)).toEqual(include);
    expect(decideSweepTarget(spec(GLOBAL_CRED), personalOwned(), NOT_READ, enforce)).toEqual(include);
  });

  it("en personlig tenant uten profilrad eller med `owner_controlled` trenger aldri tilkoblingsfakta", () => {
    for (const facts of [personal, personalOwned()]) {
      for (const env of [off, observe, enforce]) {
        expect(connectionFactsNeeded(spec(GLOBAL_CRED), facts, env)).toBe(false);
        expect(connectionFactsNeeded(spec(PER_ORG), facts, env)).toBe(false);
      }
    }
  });
});

/** De eksterne reglene i fast rekkefølge (d), delt av business-tenanten (d) og av den personlige tenanten MED en ikke-eierkontrollert profilrad (e): samme kode per regel. */
const EXTERNAL_RULE_CASES: Array<[string, DecisionSpec, SweepDecision]> = [
  ["identitet = eier", spec({ identity: "owner" }), exclude("external_org_owner_identity")],
  ["mottaker = eier", spec({ audience: "owner" }), exclude("external_org_owner_audience")],
  ["modellbruk", spec({ uses_model: true }), exclude("external_org_model_egress_unsettled")],
  ["delt eier-credential", spec(GLOBAL_CRED), exclude("external_org_shared_credential")],
  ["identitet = system + delt credential (Q-48)", spec({ identity: "system", ...GLOBAL_CRED }), exclude("external_org_shared_credential")],
  ["rent org-internt vedlikehold", INTERNAL, include],
  ["org-internt vedlikehold med retensjon (ingen modell, ingen credential)", spec(), include]
];

describe("WP-MC9 avgjørelse (c): eierkontrollert org beholder dagens fan-out (D-41)", () => {
  it("alle sveiptyper tas med når MC6a er av, uansett tilkoblingsfakta", () => {
    const specs = [INTERNAL, spec({ identity: "owner", audience: "owner", ...GLOBAL_CRED }), spec({ uses_model: true }), spec(GLOBAL_CRED), spec(PER_ORG), spec({ identity: "system", ...GLOBAL_CRED })];
    for (const s of specs) {
      for (const connections of [NOT_READ, LEGACY, ALLOW, DENY]) expect(decideSweepTarget(s, owned(), connections, off)).toEqual(include);
    }
  });

  it("alle livssyklustilstander tas med (A4e: livssyklus er bevisst IKKE en del av avgjørelsen)", () => {
    for (const lifecycle of ORG_LIFECYCLE_STATES) {
      expect(decideSweepTarget(INTERNAL, owned(lifecycle), NOT_READ, off)).toEqual(include);
      expect(decideSweepTarget(spec(GLOBAL_CRED), owned(lifecycle), LEGACY, enforce)).toEqual(include);
    }
  });

  it("V3: et sveip med connector_ids og MC6a på følger MC6a: avslag = connection_not_usable, legacy og allow = ta med", () => {
    for (const env of [observe, enforce]) {
      const s = spec(GLOBAL_CRED);
      expect(decideSweepTarget(s, owned(), DENY, env)).toEqual(exclude("connection_not_usable"));
      expect(decideSweepTarget(s, owned(), LEGACY, env)).toEqual(include);
      expect(decideSweepTarget(s, owned(), ALLOW, env)).toEqual(include);
    }
  });

  it("V3: ikke-lest tilkoblingsfakta der avgjørelsen trenger dem er `unavailable` (en feil i kallekjeden), aldri en stille ta-med", () => {
    expect(decideSweepTarget(spec(GLOBAL_CRED), owned(), NOT_READ, observe)).toEqual(unavailable);
    expect(decideSweepTarget(spec(GLOBAL_CRED), owned(), NOT_READ, enforce)).toEqual(unavailable);
  });

  it("V3 gjelder ikke sveip uten connector_ids: avslag og ikke-lest påvirker dem ikke", () => {
    for (const env of [off, observe, enforce]) {
      for (const connections of [NOT_READ, LEGACY, ALLOW, DENY]) expect(decideSweepTarget(INTERNAL, owned(), connections, env)).toEqual(include);
    }
  });

  it("V3 gjelder ikke når MC6a er av: et avslag i registeret ekskluderer ingenting", () => {
    expect(decideSweepTarget(spec(GLOBAL_CRED), owned(), DENY, off)).toEqual(include);
  });
});

describe("WP-MC9 avgjørelse (d): ekstern org er default-deny (V1/V2), reglene i fast rekkefølge", () => {
  for (const [name, s, expected] of EXTERNAL_RULE_CASES) {
    it(`${name}: ${expected.kind === "exclude" ? expected.code : "ta med"}`, () => {
      for (const env of [off, observe, enforce]) {
        for (const connections of [NOT_READ, LEGACY, ALLOW, DENY]) expect(decideSweepTarget(s, external(), connections, env)).toEqual(expected);
      }
    });
  }

  it("rekkefølgen: identitet slår mottaker slår modell slår delt credential", () => {
    expect(decideSweepTarget(spec({ identity: "owner", audience: "owner", uses_model: true, ...GLOBAL_CRED }), external(), NOT_READ, enforce)).toEqual(exclude("external_org_owner_identity"));
    expect(decideSweepTarget(spec({ audience: "owner", uses_model: true, ...GLOBAL_CRED }), external(), NOT_READ, enforce)).toEqual(exclude("external_org_owner_audience"));
    expect(decideSweepTarget(spec({ uses_model: true, ...GLOBAL_CRED }), external(), NOT_READ, enforce)).toEqual(exclude("external_org_model_egress_unsettled"));
  });

  it("alle livssyklustilstander gir samme svar for en ekstern org (livssyklus er ikke en del av avgjørelsen)", () => {
    for (const lifecycle of ORG_LIFECYCLE_STATES) {
      expect(decideSweepTarget(INTERNAL, external(lifecycle), NOT_READ, enforce)).toEqual(include);
      expect(decideSweepTarget(spec(GLOBAL_CRED), external(lifecycle), NOT_READ, enforce)).toEqual(exclude("external_org_shared_credential"));
    }
  });

  it("per_org: kun en registrert og brukbar EGEN rad (`allow`) tar den med; legacy, avslag og ikke-lest ekskluderes", () => {
    expect(decideSweepTarget(spec(PER_ORG), external(), ALLOW, enforce)).toEqual(include);
    for (const connections of [LEGACY, DENY, NOT_READ]) {
      expect(decideSweepTarget(spec(PER_ORG), external(), connections, enforce)).toEqual(exclude("external_org_no_own_connection"));
    }
  });

  it("per_org bruker tilkoblingsfaktaene uavhengig av MC6a-modus (en ekstern org har aldri en «legacy»-vei)", () => {
    for (const env of [off, observe, enforce]) {
      expect(decideSweepTarget(spec(PER_ORG), external(), ALLOW, env)).toEqual(include);
      expect(decideSweepTarget(spec(PER_ORG), external(), LEGACY, env)).toEqual(exclude("external_org_no_own_connection"));
    }
  });

  it("per_org med eier-identitet, eier-mottaker eller modell ekskluderes av den tidligere regelen selv med `allow`", () => {
    expect(decideSweepTarget(spec({ ...PER_ORG, identity: "owner" }), external(), ALLOW, enforce)).toEqual(exclude("external_org_owner_identity"));
    expect(decideSweepTarget(spec({ ...PER_ORG, audience: "owner" }), external(), ALLOW, enforce)).toEqual(exclude("external_org_owner_audience"));
    expect(decideSweepTarget(spec({ ...PER_ORG, uses_model: true }), external(), ALLOW, enforce)).toEqual(exclude("external_org_model_egress_unsettled"));
  });
});

describe("WP-MC9 avgjørelse (e): personlig tenant MED en ikke-eierkontrollert profilrad følger de eksterne reglene (F2, fail closed)", () => {
  for (const [name, s, expected] of EXTERNAL_RULE_CASES) {
    it(`${name}: ${expected.kind === "exclude" ? expected.code : "ta med"}, samme svar som for en business-tenant med samme profil (aldri org_profile_missing: profilen finnes)`, () => {
      for (const env of [off, observe, enforce]) {
        for (const connections of [NOT_READ, LEGACY, ALLOW, DENY]) {
          expect(decideSweepTarget(s, personalExternal(), connections, env)).toEqual(expected);
          expect(decideSweepTarget(s, personalExternal(), connections, env)).toEqual(decideSweepTarget(s, external(), connections, env));
        }
      }
    });
  }

  it("rekkefølgen er den samme: identitet slår mottaker slår modell slår delt credential", () => {
    expect(decideSweepTarget(spec({ identity: "owner", audience: "owner", uses_model: true, ...GLOBAL_CRED }), personalExternal(), NOT_READ, enforce)).toEqual(exclude("external_org_owner_identity"));
    expect(decideSweepTarget(spec({ audience: "owner", uses_model: true, ...GLOBAL_CRED }), personalExternal(), NOT_READ, enforce)).toEqual(exclude("external_org_owner_audience"));
    expect(decideSweepTarget(spec({ uses_model: true, ...GLOBAL_CRED }), personalExternal(), NOT_READ, enforce)).toEqual(exclude("external_org_model_egress_unsettled"));
  });

  it("per_org: kun en registrert og brukbar EGEN rad (`allow`) tar den med, og tilkoblingsfaktaene trengs (leses) bare for per_org som ingen tidligere regel ekskluderer", () => {
    expect(decideSweepTarget(spec(PER_ORG), personalExternal(), ALLOW, enforce)).toEqual(include);
    for (const connections of [LEGACY, DENY, NOT_READ]) expect(decideSweepTarget(spec(PER_ORG), personalExternal(), connections, enforce)).toEqual(exclude("external_org_no_own_connection"));
    for (const env of [off, observe, enforce]) {
      expect(connectionFactsNeeded(spec(PER_ORG), personalExternal(), env)).toBe(true);
      expect(connectionFactsNeeded(spec({ ...PER_ORG, identity: "owner" }), personalExternal(), env)).toBe(false);
      expect(connectionFactsNeeded(spec({ ...PER_ORG, audience: "owner" }), personalExternal(), env)).toBe(false);
      expect(connectionFactsNeeded(spec({ ...PER_ORG, uses_model: true }), personalExternal(), env)).toBe(false);
      expect(connectionFactsNeeded(spec(GLOBAL_CRED), personalExternal(), env)).toBe(false);
      expect(connectionFactsNeeded(INTERNAL, personalExternal(), env)).toBe(false);
    }
  });

  it("alle livssyklustilstander gir samme svar (livssyklus er ikke en del av avgjørelsen)", () => {
    for (const lifecycle of ORG_LIFECYCLE_STATES) {
      expect(decideSweepTarget(INTERNAL, personalExternal(lifecycle), NOT_READ, enforce), lifecycle).toEqual(include);
      expect(decideSweepTarget(spec(GLOBAL_CRED), personalExternal(lifecycle), NOT_READ, enforce), lifecycle).toEqual(exclude("external_org_shared_credential"));
    }
  });

  it("en ukjent relasjon, også en som bare ligner `owner_controlled`, er ikke `owner_controlled`: den følger de eksterne reglene (kun NØYAKTIG `owner_controlled` slipper gjennom uendret)", () => {
    for (const relation of ["partner", "Owner_Controlled", "OWNER_CONTROLLED", " owner_controlled", "owner_controlled ", "owner_controlled\n", "owner", "external ", ""]) {
      const facts = personalWithRelation(relation);
      expect(decideSweepTarget(spec(GLOBAL_CRED), facts, LEGACY, enforce), JSON.stringify(relation)).toEqual(exclude("external_org_shared_credential"));
      expect(decideSweepTarget(spec({ identity: "owner" }), facts, LEGACY, enforce), JSON.stringify(relation)).toEqual(exclude("external_org_owner_identity"));
      expect(decideSweepTarget(INTERNAL, facts, LEGACY, enforce), JSON.stringify(relation)).toEqual(include);
      expect(decideSweepTarget(spec(PER_ORG), facts, NOT_READ, enforce), JSON.stringify(relation)).toEqual(exclude("external_org_no_own_connection"));
      expect(connectionFactsNeeded(spec(PER_ORG), facts, enforce), JSON.stringify(relation)).toBe(true);
    }
  });

  it("en ekstern org i owner_tenants (A6) ekskluderes fra alle sveip også når den er personlig tenant med profilrad (uendret)", () => {
    for (const facts of [personalExternal(), personalOwned(), personal]) {
      for (const s of [INTERNAL, spec(GLOBAL_CRED), spec({ uses_model: true })]) {
        expect(decideSweepTarget(s, { ...facts, external_in_owner_tenants: true }, ALLOW, enforce)).toEqual(exclude("external_tenant_in_owner_tenants"));
      }
    }
  });

  it("mot de ekte registerradene: en personlig tenant med en `external` profilrad får akkurat det en ekstern business-tenant får", () => {
    for (const row of SWEEP_REGISTRY.values()) {
      for (const connections of [NOT_READ, ALLOW]) expect(decideSweepTarget(row, personalExternal(), connections, enforce), row.job_name).toEqual(decideSweepTarget(row, external(), connections, enforce));
    }
  });
});

describe("WP-MC9 avgjørelse (b): business-tenant uten org-profil (V4, eierskapet er UKJENT)", () => {
  it("de eksterne reglene gjelder, med koden org_profile_missing på det som ekskluderes", () => {
    for (const s of [spec({ identity: "owner" }), spec({ audience: "owner" }), spec({ uses_model: true }), spec(GLOBAL_CRED), spec(PER_ORG)]) {
      for (const connections of [NOT_READ, LEGACY, DENY]) {
        expect(decideSweepTarget(s, noProfile, connections, enforce)).toEqual(exclude("org_profile_missing"));
      }
    }
    expect(decideSweepTarget(spec(PER_ORG), noProfile, ALLOW, enforce)).toEqual(include);
  });

  it("org-internt vedlikehold (ingen modell, ingen credential, ingen eier) kjører fortsatt", () => {
    for (const env of [off, observe, enforce]) expect(decideSweepTarget(INTERNAL, noProfile, NOT_READ, env)).toEqual(include);
  });

  it("er bevisst strengere enn en eierkontrollert org: samme sveip som tas med for `owner_controlled` ekskluderes uten profil", () => {
    const s = spec(GLOBAL_CRED);
    expect(decideSweepTarget(s, owned(), LEGACY, enforce)).toEqual(include);
    expect(decideSweepTarget(s, noProfile, LEGACY, enforce)).toEqual(exclude("org_profile_missing"));
  });
});

describe("WP-MC9 avgjørelse: ukjente verdier feiler lukket", () => {
  it("en ukjent eierskapsrelasjon behandles som ekstern (aldri den slappe veien)", () => {
    const odd = { tenant_kind: "business", profile: { ownership_relation: "partner" as unknown as OrgOwnershipRelation, lifecycle_state: "active" }, external_in_owner_tenants: false } as const;
    expect(decideSweepTarget(spec(GLOBAL_CRED), odd, LEGACY, enforce)).toEqual(exclude("external_org_shared_credential"));
    expect(decideSweepTarget(INTERNAL, odd, LEGACY, enforce)).toEqual(include);
  });

  it("en ukjent tenant-art behandles som business (aldri «personlig, ta med»)", () => {
    const odd = { tenant_kind: "agency" as unknown as "business", profile: null, external_in_owner_tenants: false } as const;
    expect(decideSweepTarget(spec(GLOBAL_CRED), odd, LEGACY, enforce)).toEqual(exclude("org_profile_missing"));
  });

  it("en ukjent tilkoblingsfaktum-art er aldri `allow`", () => {
    const odd = { kind: "maybe" } as unknown as SweepConnectionFacts;
    expect(decideSweepTarget(spec(PER_ORG), external(), odd, enforce)).toEqual(exclude("external_org_no_own_connection"));
  });
});

describe("WP-MC9 avgjørelse: connectionFactsNeeded følger nøyaktig der avgjørelsen bruker dem", () => {
  it("eierkontrollert: kun med connector_ids og MC6a på", () => {
    expect(connectionFactsNeeded(spec(GLOBAL_CRED), owned(), off)).toBe(false);
    expect(connectionFactsNeeded(spec(GLOBAL_CRED), owned(), observe)).toBe(true);
    expect(connectionFactsNeeded(spec(GLOBAL_CRED), owned(), enforce)).toBe(true);
    expect(connectionFactsNeeded(INTERNAL, owned(), enforce)).toBe(false);
  });

  it("ekstern/ukjent: kun for per_org som ingen tidligere regel ekskluderer", () => {
    expect(connectionFactsNeeded(spec(PER_ORG), external(), off)).toBe(true);
    expect(connectionFactsNeeded(spec(PER_ORG), noProfile, off)).toBe(true);
    expect(connectionFactsNeeded(spec({ ...PER_ORG, identity: "owner" }), external(), off)).toBe(false);
    expect(connectionFactsNeeded(spec({ ...PER_ORG, audience: "owner" }), external(), off)).toBe(false);
    expect(connectionFactsNeeded(spec({ ...PER_ORG, uses_model: true }), external(), off)).toBe(false);
    expect(connectionFactsNeeded(spec(GLOBAL_CRED), external(), enforce)).toBe(false);
    expect(connectionFactsNeeded(INTERNAL, external(), enforce)).toBe(false);
  });

  it("aldri for manglende fakta, en ekstern org i owner_tenants eller en personlig tenant uten profilrad", () => {
    expect(connectionFactsNeeded(spec(PER_ORG), null, enforce)).toBe(false);
    expect(connectionFactsNeeded(spec(PER_ORG), { ...external(), external_in_owner_tenants: true }, enforce)).toBe(false);
    expect(connectionFactsNeeded(spec(GLOBAL_CRED), personal, enforce)).toBe(false);
  });

  it("F2: konsistens over HELE kombinasjonsrommet: connectionFactsNeeded er sann NØYAKTIG når avgjørelsen avhenger av tilkoblingsfaktaene (aldri en lesing som ikke trengs, aldri et faktum som trengs men ikke leses, aldri `unavailable` fordi noe ikke ble lest)", () => {
    const kinds = ["business", "other", "agency"] as const; // «agency» = en ukjent art (behandles som business)
    const relations = ["owner_controlled", "external", "partner", "Owner_Controlled", " owner_controlled", "owner_controlled\n", ""] as const;
    const profiles: Array<OrgProfileFacts | null> = [null];
    for (const relation of relations) {
      for (const lifecycle of ORG_LIFECYCLE_STATES) profiles.push({ ownership_relation: relation as unknown as OrgOwnershipRelation, lifecycle_state: lifecycle });
    }
    const factsSpace: Array<OrgFacts | null> = [null];
    for (const kind of kinds) {
      for (const profile of profiles) {
        for (const inOwnerTenants of [false, true]) factsSpace.push({ tenant_kind: kind as unknown as "business", profile, external_in_owner_tenants: inOwnerTenants });
      }
    }
    const connectorSets: string[][] = [[], ["stripe"], ["gmail", "google_calendar"]];
    const connectionFacts = [NOT_READ, LEGACY, ALLOW, DENY];
    const deviations: string[] = [];
    let cells = 0;
    for (const facts of factsSpace) {
      for (const identity of SWEEP_IDENTITIES) {
        for (const audience of SWEEP_AUDIENCES) {
          for (const uses_model of [false, true]) {
            for (const credentials of SWEEP_CREDENTIALS) {
              for (const connector_ids of connectorSets) {
                for (const env of [off, observe, enforce]) {
                  const s: DecisionSpec = { identity, audience, uses_model, credentials, connector_ids };
                  const answers = connectionFacts.map((connections) => decideSweepTarget(s, facts, connections, env));
                  const dependsOnConnections = new Set(answers.map((a) => JSON.stringify(a))).size > 1;
                  const needed = connectionFactsNeeded(s, facts, env);
                  cells += 1;
                  const where = JSON.stringify({ s, facts, mode: env.connections_mode });
                  if (needed !== dependsOnConnections) deviations.push(`needed=${needed} men avgjørelsen ${dependsOnConnections ? "avhenger" : "avhenger IKKE"} av tilkoblingsfaktaene: ${where}`);
                  if (facts !== null && !needed && answers[0]?.kind === "unavailable") deviations.push(`unavailable fordi tilkoblingsfaktaene ikke ble lest, selv om de ikke trengs: ${where}`);
                  if (needed && answers.slice(1).some((a) => a.kind === "unavailable")) deviations.push(`unavailable selv om tilkoblingsfaktaene er lest: ${where}`);
                }
              }
            }
          }
        }
      }
    }
    // (1 + 3 arter x (1 + 7 relasjoner x 6 livssyklustilstander) profiler x 2) x 3 x 2 x 2 x 3 x 3 spesifikasjoner x 3 moduser
    expect(cells).toBe((1 + 3 * (1 + 7 * 6) * 2) * 3 * 2 * 2 * 3 * 3 * 3);
    expect(deviations.slice(0, 10)).toEqual([]);
  });
});

describe("WP-MC9 avgjørelse: svarene er frosne og kodene tilhører det lukkede settet", () => {
  it("include og unavailable er frosne delte objekter; en ekskludering er frosset", () => {
    const a = decideSweepTarget(INTERNAL, owned(), NOT_READ, off);
    const b = decideSweepTarget(INTERNAL, owned(), NOT_READ, off);
    expect(a).toBe(b);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(decideSweepTarget(INTERNAL, null, NOT_READ, off))).toBe(true);
    expect(Object.isFrozen(decideSweepTarget(spec(GLOBAL_CRED), external(), NOT_READ, off))).toBe(true);
    expect(() => {
      (a as { kind: string }).kind = "exclude";
    }).toThrow(TypeError);
  });

  it("CONNECTION_FACTS_NOT_READ er frosset", () => {
    expect(Object.isFrozen(CONNECTION_FACTS_NOT_READ)).toBe(true);
  });
});

/**
 * Fasit-orakelet: en lineær beslutningsliste skrevet UAVHENGIG av implementasjonens kodestruktur (ingen delt hjelpefunksjon). Hver gren bærer sin egen begrunnelse.
 */
function oracle(s: DecisionSpec, facts: { kind: "business" | "other"; relation: "owner_controlled" | "external" | "unknown" | "none"; inOwnerTenants: boolean }, conn: SweepConnectionFacts["kind"], mode: ConnectionsMode): string {
  if (facts.inOwnerTenants) return "exclude:external_tenant_in_owner_tenants";
  // F2: en personlig tenant går uendret gjennom (uten V3) KUN uten profilrad eller med nøyaktig `owner_controlled`; enhver annen profil (`external` eller en ukjent relasjon) følger de eksterne reglene under
  if (facts.kind === "other" && (facts.relation === "none" || facts.relation === "owner_controlled")) return "include";
  const hasConnectors = s.connector_ids.length > 0;
  if (facts.relation === "owner_controlled") {
    if (hasConnectors && mode !== "off") {
      if (conn === "not_read") return "unavailable";
      if (conn === "deny") return "exclude:connection_not_usable";
    }
    return "include";
  }
  const missing = facts.relation === "none";
  const pick = (specific: string): string => `exclude:${missing ? "org_profile_missing" : specific}`;
  if (s.identity === "owner") return pick("external_org_owner_identity");
  if (s.audience === "owner") return pick("external_org_owner_audience");
  if (s.uses_model) return pick("external_org_model_egress_unsettled");
  if (s.credentials === "owner_global") return pick("external_org_shared_credential");
  if (s.credentials === "per_org" && conn !== "allow") return pick("external_org_no_own_connection");
  return "include";
}

describe("WP-MC9 avgjørelse: fasit-orakel over HELE kryssproduktet", () => {
  it("implementasjonen og orakelet er enige i hver eneste celle", () => {
    const modes: ConnectionsMode[] = ["off", "observe", "enforce"];
    const connKinds: Array<SweepConnectionFacts["kind"]> = ["not_read", "legacy", "allow", "deny"];
    const connByKind: Record<SweepConnectionFacts["kind"], SweepConnectionFacts> = { not_read: NOT_READ, legacy: LEGACY, allow: ALLOW, deny: DENY };
    const relations = ["owner_controlled", "external", "unknown", "none"] as const;
    const kinds = ["business", "other"] as const;
    let cells = 0;
    for (const identity of SWEEP_IDENTITIES) {
      for (const audience of SWEEP_AUDIENCES) {
        for (const uses_model of [false, true]) {
          for (const credentials of SWEEP_CREDENTIALS) {
            // Registerets egen regel: tomme connector_ids hvis og bare hvis credentials = none.
            const s: DecisionSpec = { identity, audience, uses_model, credentials, connector_ids: credentials === "none" ? [] : ["stripe"] };
            for (const kind of kinds) {
              for (const relation of relations) {
                for (const inOwnerTenants of [false, true]) {
                  for (const conn of connKinds) {
                    for (const mode of modes) {
                      const facts: OrgFacts = {
                        tenant_kind: kind,
                        profile: relation === "none" ? null : { ownership_relation: relation === "unknown" ? ("partner" as unknown as OrgOwnershipRelation) : relation, lifecycle_state: "active" },
                        external_in_owner_tenants: inOwnerTenants
                      };
                      const got = decideSweepTarget(s, facts, connByKind[conn], { connections_mode: mode });
                      const gotText = got.kind === "exclude" ? `exclude:${got.code}` : got.kind;
                      expect(gotText, JSON.stringify({ s, kind, relation, inOwnerTenants, conn, mode })).toBe(oracle(s, { kind, relation, inOwnerTenants }, conn, mode));
                      cells += 1;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    // 3 x 2 x 2 x 3 spesifikasjoner x 2 arter x 4 eierskap (eierkontrollert, ekstern, ukjent relasjon, ingen profil) x 2 x 4 tilkoblingsfakta x 3 moduser
    expect(cells).toBe(3 * 2 * 2 * 3 * 2 * 4 * 2 * 4 * 3);
  });

  it("hver eneste ekskluderingskode kan nås fra en celle (ingen død kode i det lukkede settet)", () => {
    const reached = new Set<string>();
    const connByKind = [NOT_READ, LEGACY, ALLOW, DENY];
    for (const s of [INTERNAL, spec({ identity: "owner" }), spec({ audience: "owner" }), spec({ uses_model: true }), spec(GLOBAL_CRED), spec(PER_ORG)]) {
      for (const facts of [owned(), external(), noProfile, personal, { ...external(), external_in_owner_tenants: true }]) {
        for (const conn of connByKind) {
          for (const env of [off, observe, enforce]) {
            const d = decideSweepTarget(s, facts, conn, env);
            if (d.kind === "exclude") reached.add(d.code);
          }
        }
      }
    }
    expect([...reached].sort()).toEqual([...SWEEP_EXCLUSION_CODES].sort());
  });
});

describe("WP-MC9 avgjørelse mot de ekte registerradene (24)", () => {
  const rows = [...SWEEP_REGISTRY.values()];
  // Fiksrunde 1 (F3): `memory-reembed-sweep` og `vision-maintenance-sweep` er omklassifisert til `uses_model: false` (lokal-kun embedding er ikke modellegress), så de er nå org-interne: tolv, ikke ti.
  // WP-MC9a: EV11-utfallslagersveipet (`evolution-outcome-ledger-sweep`: rent databasesveip, ingen identitet, credential, modell eller eier-mottaker) er det trettende.
  const eligibleWhenExternal = new Set([
    "finance-spend-integrity-sweep", "business-open-loop-sweep", "business-scoring-recalc", "growth-action-recommendation-sweep", "location-retention-sweep", "health-retention-sweep",
    "vision-retention-sweep", "vision-maintenance-sweep", "memory-resensitize-sweep", "memory-profile-sweep", "memory-reembed-sweep", "tool-ledger-reconcile", "evolution-outcome-ledger-sweep"
  ]);

  it("en ekstern org får akkurat de tretten rene org-interne vedlikeholdssveipene og ingen connector-, eier- eller modellsveip", () => {
    const included = rows.filter((row) => decideSweepTarget(row, external(), NOT_READ, enforce).kind === "include").map((row) => row.job_name).sort();
    expect(included).toEqual([...eligibleWhenExternal].sort());
    expect(included).toHaveLength(13);
  });

  it("en eierkontrollert org får alle 24 når MC6a er av eller registeret er tomt (legacy)", () => {
    for (const row of rows) {
      expect(decideSweepTarget(row, owned(), LEGACY, enforce), row.job_name).toEqual(include);
      expect(decideSweepTarget(row, owned(), NOT_READ, off), row.job_name).toEqual(include);
    }
  });

  it("business-tenant uten profil får de samme tretten som en ekstern org, og de 11 andre ekskluderes med org_profile_missing", () => {
    const excluded = rows.filter((row) => !eligibleWhenExternal.has(row.job_name));
    expect(excluded).toHaveLength(11);
    for (const row of rows) {
      const got = decideSweepTarget(row, noProfile, NOT_READ, enforce);
      expect(got, row.job_name).toEqual(eligibleWhenExternal.has(row.job_name) ? include : exclude("org_profile_missing"));
    }
  });

  it("det ENESTE retensjonssveipet en ekstern org IKKE får er memory-retention (LLM-konsolidering); de seks øvrige retensjonssveipene kjører, også vision-maintenance (F3) og EV11-utfallslageret", () => {
    const retentionNotRun = rows.filter((row) => row.retention && decideSweepTarget(row, external(), NOT_READ, enforce).kind === "exclude").map((row) => row.job_name).sort();
    expect(retentionNotRun).toEqual(["memory-retention-sweep"]);
    expect(rows.filter((row) => row.retention)).toHaveLength(7);
    const outcomeLedger = rows.find((row) => row.job_name === "evolution-outcome-ledger-sweep");
    expect(outcomeLedger).toBeDefined();
    if (outcomeLedger !== undefined) {
      for (const env of [off, observe, enforce]) {
        expect(decideSweepTarget(outcomeLedger, external(), NOT_READ, env)).toEqual(include);
        expect(decideSweepTarget(outcomeLedger, noProfile, NOT_READ, env)).toEqual(include);
        expect(decideSweepTarget(outcomeLedger, { ...external(), external_in_owner_tenants: true }, NOT_READ, env)).toEqual(exclude("external_tenant_in_owner_tenants"));
      }
      expect(connectionFactsNeeded(outcomeLedger, owned(), enforce)).toBe(false);
    }
  });

  it("de to omklassifiserte sveipene (F3) følger NØYAKTIG de samme reglene som de andre org-interne: ekskludert kun av A6, aldri av modell, og aldri V3 (ingen connectorer)", () => {
    for (const name of ["memory-reembed-sweep", "vision-maintenance-sweep"]) {
      const row = rows.find((r) => r.job_name === name);
      expect(row, name).toBeDefined();
      if (row === undefined) continue;
      for (const env of [off, observe, enforce]) {
        expect(decideSweepTarget(row, external(), NOT_READ, env), name).toEqual(include);
        expect(decideSweepTarget(row, noProfile, NOT_READ, env), name).toEqual(include);
        expect(decideSweepTarget(row, { ...external(), external_in_owner_tenants: true }, NOT_READ, env), name).toEqual(exclude("external_tenant_in_owner_tenants"));
      }
      expect(connectionFactsNeeded(row, owned(), enforce), name).toBe(false);
      expect(decideSweepTarget(row, owned(), DENY, enforce), name).toEqual(include);
    }
    // Motvekten: memory-retention er fortsatt modellegress (LLM-kall) og kommer ikke inn.
    const retention = rows.find((r) => r.job_name === "memory-retention-sweep");
    expect(retention).toBeDefined();
    if (retention !== undefined) {
      expect(decideSweepTarget(retention, external(), NOT_READ, enforce)).toEqual(exclude("external_org_model_egress_unsettled"));
      expect(decideSweepTarget(retention, noProfile, NOT_READ, enforce)).toEqual(exclude("org_profile_missing"));
    }
  });

  it("de personlige tenantene i alle-katalogen er uberørt for alle 24", () => {
    for (const row of rows) expect(decideSweepTarget(row, personal, NOT_READ, enforce), row.job_name).toEqual(include);
  });
});
