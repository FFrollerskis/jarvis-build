import { describe, expect, it } from "vitest";
import {
  DEFAULT_ORG_COOLING_OFF_DAYS,
  ExternalTenantInOwnerTenantsError,
  MC_MEMBERSHIP_V2_ENV,
  MEMBERSHIP_STATUSES,
  MEMBERSHIP_STATUS_PAIRS,
  MIN_ORG_COOLING_OFF_DAYS,
  ORG_LIFECYCLE_PAIRS,
  ORG_LIFECYCLE_STATES,
  ORG_OWNERSHIP_RELATIONS,
  ORG_ROLES,
  ORG_ROLES_DAY1_ACTIVE,
  assertNoExternalTenantInOwnerTenants,
  deriveOrgOwnershipRelation,
  effectiveOrgRoles,
  evaluateMembershipUsability,
  evaluateOrgLifecycleTransition,
  externalOwnerTenantViolations,
  membershipTransitionAllowed,
  membershipV2Enabled,
  normalizeOrgReason,
  orgCoolingOffElapsed,
  orgLifecycleCapabilities,
  orgLifecycleTransitionAllowed,
  parseMembershipLimits,
  parseOrgLegalIdentity,
  validateOrgRoleAssignment
} from "../src/index.ts";

/**
 * WP-MC2 (HF3 MC-2): REN logikk for org-profil, medlemskap v2 og org-livssyklus. Alle forventede matriser er skrevet for hånd HER (uavhengig av implementasjonen), så en stille endring av en
 * overgang, en kapabilitet eller et vokabular gir en rød test. Databasen (CHECK, triggere) holdes i takt med disse listene av `modules/core/test/wpmc2-schema.test.ts`.
 */

describe("A: flagget JARVIS_MC_MEMBERSHIP_V2 er kun PÅ for den eksakte verdien «true»", () => {
  it("navnet er stabilt og leses fra miljøet", () => {
    expect(MC_MEMBERSHIP_V2_ENV).toBe("JARVIS_MC_MEMBERSHIP_V2");
    expect(membershipV2Enabled({ JARVIS_MC_MEMBERSHIP_V2: "true" })).toBe(true);
  });

  it("alt annet er AV: usatt, tom, store bokstaver, 1, on, yes, mellomrom, linjeskift, false", () => {
    for (const v of [undefined, "", "TRUE", "True", "1", "on", "yes", " true", "true ", "true\n", "tru", "false", "0", "enforce"]) {
      expect(membershipV2Enabled({ JARVIS_MC_MEMBERSHIP_V2: v }), JSON.stringify(v)).toBe(false);
    }
    expect(membershipV2Enabled({})).toBe(false);
  });

  it("standardargumentet er process.env (og flagget leses ikke fra noe annet navn)", () => {
    const saved = process.env["JARVIS_MC_MEMBERSHIP_V2"];
    try {
      process.env["JARVIS_MC_MEMBERSHIP_V2"] = "true";
      expect(membershipV2Enabled()).toBe(true);
      delete process.env["JARVIS_MC_MEMBERSHIP_V2"];
      expect(membershipV2Enabled()).toBe(false);
    } finally {
      if (saved === undefined) delete process.env["JARVIS_MC_MEMBERSHIP_V2"];
      else process.env["JARVIS_MC_MEMBERSHIP_V2"] = saved;
    }
    expect(membershipV2Enabled({ JARVIS_MC_MEMBERSHIP_V1: "true", JARVIS_MC: "true" })).toBe(false);
  });
});

describe("B: org-livssyklus - tilstander, lovlige overganger, kapabiliteter", () => {
  const STATES = ["active", "suspended", "offboarding", "archived", "delete_pending", "deleted"];
  /** Håndskrevet: NØYAKTIG de lovlige parene (HF3 §13.4). Alt annet er ulovlig. */
  const LEGAL = new Set([
    "active>suspended", "active>offboarding",
    "suspended>active", "suspended>offboarding",
    "offboarding>suspended", "offboarding>archived",
    "archived>suspended", "archived>delete_pending",
    "delete_pending>archived", "delete_pending>deleted"
  ]);

  it("de seks tilstandene i planens rekkefølge", () => {
    expect([...ORG_LIFECYCLE_STATES]).toEqual(STATES);
  });

  it("alle 36 par: kun de 10 lovlige er tillatt (ingen selv-overgang, deleted er terminal)", () => {
    let legal = 0;
    for (const from of STATES) {
      for (const to of STATES) {
        const expected = LEGAL.has(`${from}>${to}`);
        expect(orgLifecycleTransitionAllowed(from, to), `${from}>${to}`).toBe(expected);
        if (expected) legal += 1;
      }
    }
    expect(legal).toBe(10);
    expect([...ORG_LIFECYCLE_PAIRS].sort()).toEqual([...LEGAL].sort());
  });

  it("ukjente tilstander og ikke-tekst er aldri lovlige (fail closed)", () => {
    for (const bad of ["", "ACTIVE", "Active", "paused", "active ", "__proto__", "constructor", "toString"]) {
      expect(orgLifecycleTransitionAllowed(bad, "suspended"), bad).toBe(false);
      expect(orgLifecycleTransitionAllowed("active", bad), bad).toBe(false);
    }
    expect(orgLifecycleTransitionAllowed(undefined as unknown as string, "active")).toBe(false);
  });

  it("kapabiliteter: kun active skriver; active/suspended/offboarding har sesjoner; archived/delete_pending/deleted har verken sesjoner eller skriving", () => {
    expect(orgLifecycleCapabilities("active")).toEqual({ sessions_allowed: true, writes_allowed: true });
    expect(orgLifecycleCapabilities("suspended")).toEqual({ sessions_allowed: true, writes_allowed: false });
    expect(orgLifecycleCapabilities("offboarding")).toEqual({ sessions_allowed: true, writes_allowed: false });
    for (const s of ["archived", "delete_pending", "deleted"]) expect(orgLifecycleCapabilities(s), s).toEqual({ sessions_allowed: false, writes_allowed: false });
  });

  it("en ukjent tilstand har INGEN kapabiliteter (fail closed, aldri «active» ved feiltolkning)", () => {
    for (const bad of ["", "ACTIVE", "unknown", "__proto__", "toString"]) expect(orgLifecycleCapabilities(bad), bad).toEqual({ sessions_allowed: false, writes_allowed: false });
  });

  const REASON = "eier ba om det";
  const ALL_FACTS = { owner_confirmed: true, connections_revoked: true, export_handled: true, retention_evaluated: true, legal_hold_clear: true, cooling_off_elapsed: true };

  it("evaluator: lovlig overgang uten krav godtas med en trimmet årsak (suspended/reaktivering/avbrutt)", () => {
    for (const [from, to] of [["active", "suspended"], ["suspended", "active"], ["offboarding", "suspended"], ["archived", "suspended"], ["delete_pending", "archived"]] as const) {
      const d = evaluateOrgLifecycleTransition({ from, to, reason: `  ${REASON}  ` });
      expect(d, `${from}>${to}`).toMatchObject({ ok: true, from, to, reason: REASON });
    }
  });

  it("evaluator: avvisningskodene kommer i fast rekkefølge (ukjent tilstand, selv-overgang, ulovlig, årsak, fakta, evidens)", () => {
    expect(evaluateOrgLifecycleTransition({ from: "nope", to: "active", reason: REASON })).toMatchObject({ ok: false, code: "unknown_state" });
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "nope", reason: REASON })).toMatchObject({ ok: false, code: "unknown_state" });
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "active", reason: REASON })).toMatchObject({ ok: false, code: "same_state" });
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "archived", reason: REASON, facts: ALL_FACTS })).toMatchObject({ ok: false, code: "illegal_transition" });
    expect(evaluateOrgLifecycleTransition({ from: "deleted", to: "active", reason: REASON, facts: ALL_FACTS })).toMatchObject({ ok: false, code: "illegal_transition" });
    // ulovlig kommer FØR manglende årsak, og årsak FØR manglende fakta
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "archived" })).toMatchObject({ ok: false, code: "illegal_transition" });
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "offboarding" })).toMatchObject({ ok: false, code: "reason_required" });
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "offboarding", reason: REASON })).toMatchObject({ ok: false, code: "facts_missing", missing_facts: ["owner_confirmed"] });
  });

  it("årsaken: påkrevd (tom/blank/ikke-tekst), maks 500 tegn, ingen kontrolltegn eller < >", () => {
    for (const bad of [undefined, null, "", "   ", "\t\n", 42, {}, []]) {
      expect(evaluateOrgLifecycleTransition({ from: "active", to: "suspended", reason: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, code: "reason_required" });
    }
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "suspended", reason: "x".repeat(501) })).toMatchObject({ ok: false, code: "reason_invalid" });
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "suspended", reason: "x".repeat(500) })).toMatchObject({ ok: true });
    for (const bad of ["a\u0000b", "a\nb", "a<b", "a>b", "a\u007fb"]) {
      expect(evaluateOrgLifecycleTransition({ from: "active", to: "suspended", reason: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, code: "reason_invalid" });
    }
  });

  /** Håndskrevet: nøyaktig hvilke fakta hver overgang krever (HF3 §13.4 «Krav»-kolonnen). */
  const REQUIRED: Record<string, string[]> = {
    "active>offboarding": ["owner_confirmed"],
    "suspended>offboarding": ["owner_confirmed"],
    "offboarding>archived": ["connections_revoked", "export_handled", "retention_evaluated"],
    "archived>delete_pending": ["owner_confirmed", "legal_hold_clear", "retention_evaluated"],
    "delete_pending>deleted": ["owner_confirmed", "cooling_off_elapsed", "legal_hold_clear", "retention_evaluated"]
  };

  it("hver faktapåkrevd overgang: alle fakta mangler => nøyaktig de påkrevde listes (i fast rekkefølge); hvert faktum alene mangler => akkurat det listes", () => {
    for (const [pair, required] of Object.entries(REQUIRED)) {
      const [from, to] = pair.split(">") as [string, string];
      const evidence = to === "deleted" ? { evidence_ref: "erasure-receipt-1" } : {};
      const none = evaluateOrgLifecycleTransition({ from, to, reason: REASON, ...evidence });
      expect(none, pair).toMatchObject({ ok: false, code: "facts_missing", missing_facts: required });
      const full = Object.fromEntries(required.map((f) => [f, true]));
      expect(evaluateOrgLifecycleTransition({ from, to, reason: REASON, facts: full, ...evidence }), pair).toMatchObject({ ok: true });
      for (const f of required) {
        const without = Object.fromEntries(required.filter((x) => x !== f).map((x) => [x, true]));
        expect(evaluateOrgLifecycleTransition({ from, to, reason: REASON, facts: without, ...evidence }), `${pair} uten ${f}`).toMatchObject({ ok: false, code: "facts_missing", missing_facts: [f] });
      }
    }
  });

  it("et faktum teller KUN når det er det boolske `true` (ikke «true», 1, {} eller en arvet egenskap)", () => {
    for (const bad of ["true", 1, {}, [], null, undefined, "yes"]) {
      const d = evaluateOrgLifecycleTransition({ from: "active", to: "offboarding", reason: REASON, facts: { owner_confirmed: bad } });
      expect(d, JSON.stringify(bad)).toMatchObject({ ok: false, code: "facts_missing", missing_facts: ["owner_confirmed"] });
    }
    for (const bad of [null, undefined, "x", 3, []]) {
      expect(evaluateOrgLifecycleTransition({ from: "active", to: "offboarding", reason: REASON, facts: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, code: "facts_missing" });
    }
    const inherited = Object.create({ owner_confirmed: true }) as Record<string, unknown>;
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "offboarding", reason: REASON, facts: inherited })).toMatchObject({ ok: false, code: "facts_missing" });
  });

  it("overgang til deleted krever i tillegg en evidensreferanse (kvittering fra sletting): tom/for lang/ugyldig tegnsett avvises", () => {
    const base = { from: "delete_pending", to: "deleted", reason: REASON, facts: ALL_FACTS };
    expect(evaluateOrgLifecycleTransition(base)).toMatchObject({ ok: false, code: "evidence_ref_required" });
    for (const bad of ["", " ", 5, null, "a b", "a<b", "x".repeat(201), "-start", "a\nb"]) {
      expect(evaluateOrgLifecycleTransition({ ...base, evidence_ref: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, code: expect.stringMatching(/^evidence_ref_(required|invalid)$/) });
    }
    expect(evaluateOrgLifecycleTransition({ ...base, evidence_ref: "erasure-receipt:abc_1.2/3" })).toMatchObject({ ok: true, evidence_ref: "erasure-receipt:abc_1.2/3" });
    expect(evaluateOrgLifecycleTransition({ ...base, evidence_ref: "a".repeat(200) })).toMatchObject({ ok: true });
  });

  it("andre overganger bærer ingen evidensreferanse (en oppgitt ref er valgfri og returneres trimmet hvis gyldig)", () => {
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "suspended", reason: REASON })).not.toHaveProperty("evidence_ref");
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "suspended", reason: REASON, evidence_ref: "ticket-12" })).toMatchObject({ ok: true, evidence_ref: "ticket-12" });
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "suspended", reason: REASON, evidence_ref: "bad ref" })).toMatchObject({ ok: false, code: "evidence_ref_invalid" });
  });

  it("vedtaket rapporterer kapabilitetene ETTER overgangen (suspended nekter skriving, active gjenåpner)", () => {
    expect(evaluateOrgLifecycleTransition({ from: "active", to: "suspended", reason: REASON })).toMatchObject({ ok: true, capabilities_after: { sessions_allowed: true, writes_allowed: false } });
    expect(evaluateOrgLifecycleTransition({ from: "suspended", to: "active", reason: REASON })).toMatchObject({ ok: true, capabilities_after: { sessions_allowed: true, writes_allowed: true } });
    expect(evaluateOrgLifecycleTransition({ from: "offboarding", to: "archived", reason: REASON, facts: { connections_revoked: true, export_handled: true, retention_evaluated: true } }))
      .toMatchObject({ ok: true, capabilities_after: { sessions_allowed: false, writes_allowed: false } });
  });

  it("karens: 30 dager som standard, aldri kortere enn 7, nøyaktig ved grensen", () => {
    expect(DEFAULT_ORG_COOLING_OFF_DAYS).toBe(30);
    expect(MIN_ORG_COOLING_OFF_DAYS).toBe(7);
    const entered = new Date("2026-01-01T00:00:00.000Z");
    const at = (ms: number): Date => new Date(entered.getTime() + ms);
    const DAY = 86_400_000;
    expect(orgCoolingOffElapsed(entered, at(30 * DAY - 1))).toBe(false);
    expect(orgCoolingOffElapsed(entered, at(30 * DAY))).toBe(true);
    expect(orgCoolingOffElapsed(entered, at(31 * DAY))).toBe(true);
    // en kortere karens enn minimum godtas aldri: 3 dager regnes som 7
    expect(orgCoolingOffElapsed(entered, at(7 * DAY - 1), 3)).toBe(false);
    expect(orgCoolingOffElapsed(entered, at(7 * DAY), 3)).toBe(true);
    expect(orgCoolingOffElapsed(entered, at(14 * DAY), 14)).toBe(true);
    expect(orgCoolingOffElapsed(entered, at(14 * DAY - 1), 14)).toBe(false);
    // ugyldige verdier feiler lukket
    expect(orgCoolingOffElapsed(new Date("invalid"), at(100 * DAY))).toBe(false);
    expect(orgCoolingOffElapsed(entered, new Date("invalid"))).toBe(false);
    expect(orgCoolingOffElapsed(entered, at(100 * DAY), Number.NaN)).toBe(true);
    expect(orgCoolingOffElapsed(entered, at(29 * DAY), Number.NaN)).toBe(false);
  });
});

describe("C: medlemskap - status, overganger og bruksdyktighet", () => {
  const STATUSES = ["invited", "active", "suspended", "revoked"];
  const LEGAL = new Set(["invited>active", "invited>revoked", "active>suspended", "active>revoked", "suspended>active", "suspended>revoked", "revoked>invited"]);

  it("statusene og de lovlige parene (revoked går kun tilbake via ny invitasjon, ingen selv-overgang)", () => {
    expect([...MEMBERSHIP_STATUSES]).toEqual(STATUSES);
    let n = 0;
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        const expected = LEGAL.has(`${from}>${to}`);
        expect(membershipTransitionAllowed(from, to), `${from}>${to}`).toBe(expected);
        if (expected) n += 1;
      }
    }
    expect(n).toBe(7);
    expect([...MEMBERSHIP_STATUS_PAIRS].sort()).toEqual([...LEGAL].sort());
    // revoked kan ALDRI gå direkte til active/suspended (alltid via ny invitasjon)
    expect(membershipTransitionAllowed("revoked", "active")).toBe(false);
    expect(membershipTransitionAllowed("revoked", "suspended")).toBe(false);
    expect(membershipTransitionAllowed("nope", "active")).toBe(false);
    expect(membershipTransitionAllowed("active", "__proto__")).toBe(false);
  });

  const NOW = new Date("2026-06-01T12:00:00.000Z");
  const PAST = new Date("2026-05-01T00:00:00.000Z");
  const FUTURE = new Date("2026-07-01T00:00:00.000Z");

  it("kun status `active` innenfor gyldighetsvinduet er brukbart", () => {
    expect(evaluateMembershipUsability({ status: "active", valid_from: null, valid_to: null }, NOW)).toEqual({ usable: true });
    expect(evaluateMembershipUsability({ status: "active", valid_from: PAST, valid_to: FUTURE }, NOW)).toEqual({ usable: true });
    expect(evaluateMembershipUsability({ status: "active", valid_from: PAST, valid_to: null }, NOW)).toEqual({ usable: true });
    expect(evaluateMembershipUsability({ status: "active", valid_from: null, valid_to: FUTURE }, NOW)).toEqual({ usable: true });
  });

  it("status som ikke er active gir en egen detalj (aldri brukbart), uavhengig av vinduet", () => {
    expect(evaluateMembershipUsability({ status: "invited", valid_from: null, valid_to: null }, NOW)).toEqual({ usable: false, detail: "membership_invited" });
    expect(evaluateMembershipUsability({ status: "suspended", valid_from: null, valid_to: null }, NOW)).toEqual({ usable: false, detail: "membership_suspended" });
    expect(evaluateMembershipUsability({ status: "revoked", valid_from: PAST, valid_to: FUTURE }, NOW)).toEqual({ usable: false, detail: "membership_revoked" });
    expect(evaluateMembershipUsability({ status: "ACTIVE", valid_from: null, valid_to: null }, NOW)).toEqual({ usable: false, detail: "membership_unknown_status" });
    expect(evaluateMembershipUsability({ status: "", valid_from: null, valid_to: null }, NOW)).toEqual({ usable: false, detail: "membership_unknown_status" });
  });

  it("vinduet: valid_from er inklusiv, valid_to er EKSKLUSIV (utløpt i det øyeblikket valid_to nås)", () => {
    expect(evaluateMembershipUsability({ status: "active", valid_from: NOW, valid_to: null }, NOW)).toEqual({ usable: true });
    expect(evaluateMembershipUsability({ status: "active", valid_from: new Date(NOW.getTime() + 1), valid_to: null }, NOW)).toEqual({ usable: false, detail: "membership_not_started" });
    expect(evaluateMembershipUsability({ status: "active", valid_from: null, valid_to: NOW }, NOW)).toEqual({ usable: false, detail: "membership_expired" });
    expect(evaluateMembershipUsability({ status: "active", valid_from: null, valid_to: new Date(NOW.getTime() + 1) }, NOW)).toEqual({ usable: true });
    expect(evaluateMembershipUsability({ status: "active", valid_from: FUTURE, valid_to: null }, NOW)).toEqual({ usable: false, detail: "membership_not_started" });
    expect(evaluateMembershipUsability({ status: "active", valid_from: null, valid_to: PAST }, NOW)).toEqual({ usable: false, detail: "membership_expired" });
  });

  it("ugyldige datoer feiler lukket (ikke brukbart)", () => {
    expect(evaluateMembershipUsability({ status: "active", valid_from: new Date("invalid"), valid_to: null }, NOW)).toMatchObject({ usable: false });
    expect(evaluateMembershipUsability({ status: "active", valid_from: null, valid_to: new Date("invalid") }, NOW)).toMatchObject({ usable: false });
    expect(evaluateMembershipUsability({ status: "active", valid_from: null, valid_to: null }, new Date("invalid"))).toMatchObject({ usable: false });
  });
});

describe("D: roller - lukket vokabular, Day-1-aktive og legacy-fallback", () => {
  it("vokabularet er lukket og i planens rekkefølge; Day-1 aktive er KUN owner, viewer_auditor og system", () => {
    expect([...ORG_ROLES]).toEqual(["owner", "viewer_auditor", "system", "admin", "finance", "marketing", "developer", "support", "operator"]);
    expect([...ORG_ROLES_DAY1_ACTIVE]).toEqual(["owner", "viewer_auditor", "system"]);
  });

  it("tildeling: kanoniseres til vokabularrekkefølge, uten duplikater; tomme/ukjente/ikke-aktiverte avvises med navn", () => {
    expect(validateOrgRoleAssignment(["system", "owner"])).toEqual({ ok: true, roles: ["owner", "system"] });
    expect(validateOrgRoleAssignment(["viewer_auditor"])).toEqual({ ok: true, roles: ["viewer_auditor"] });
    expect(validateOrgRoleAssignment([])).toMatchObject({ ok: false, code: "roles_empty" });
    for (const bad of [undefined, null, "owner", 3, {}]) expect(validateOrgRoleAssignment(bad), JSON.stringify(bad)).toMatchObject({ ok: false, code: "roles_invalid" });
    expect(validateOrgRoleAssignment(["owner", "owner"])).toMatchObject({ ok: false, code: "role_duplicate", role: "owner" });
    expect(validateOrgRoleAssignment(["Owner"])).toMatchObject({ ok: false, code: "role_unknown", role: "Owner" });
    expect(validateOrgRoleAssignment(["superuser"])).toMatchObject({ ok: false, code: "role_unknown", role: "superuser" });
    expect(validateOrgRoleAssignment([5 as unknown as string])).toMatchObject({ ok: false, code: "role_unknown" });
    // modellert, men IKKE aktivert: hver av de seks avvises med role_not_activated
    for (const r of ["admin", "finance", "marketing", "developer", "support", "operator"]) {
      expect(validateOrgRoleAssignment(["owner", r]), r).toMatchObject({ ok: false, code: "role_not_activated", role: r });
    }
  });

  it("for mange roller avvises (maks antall i vokabularet)", () => {
    expect(validateOrgRoleAssignment(new Array(10).fill("owner"))).toMatchObject({ ok: false });
  });

  it("effektive roller: typede roller vinner; ellers kun legacy `owner` => [owner]; alt annet legacy gir INGEN typet rolle (minste privilegium)", () => {
    expect(effectiveOrgRoles({ role: "member", org_roles: ["viewer_auditor"] })).toEqual(["viewer_auditor"]);
    expect(effectiveOrgRoles({ role: "owner", org_roles: [] })).toEqual(["owner"]);
    expect(effectiveOrgRoles({ role: "owner", org_roles: null })).toEqual(["owner"]);
    expect(effectiveOrgRoles({ role: "member", org_roles: [] })).toEqual([]);
    expect(effectiveOrgRoles({ role: "delegate", org_roles: [] })).toEqual([]);
    expect(effectiveOrgRoles({ role: "Owner", org_roles: [] })).toEqual([]);
    expect(effectiveOrgRoles({ role: "owner ", org_roles: [] })).toEqual([]);
    // en korrupt verdi i listen kan aldri gi en rolle utenfor vokabularet
    expect(effectiveOrgRoles({ role: "member", org_roles: ["superuser", "owner"] })).toEqual(["owner"]);
    expect(effectiveOrgRoles({ role: "owner", org_roles: ["superuser"] })).toEqual([]);
  });
});

describe("E: grenser (limits), juridisk identitet og eierskapsrelasjon", () => {
  it("limits: tomt objekt godtas; beløp og valuta kommer sammen (ellers avvises); strengt (ukjente nøkler avvises)", () => {
    expect(parseMembershipLimits({})).toEqual({ ok: true, limits: {} });
    expect(parseMembershipLimits({ approval_limit_minor: 0, approval_currency: "NOK" })).toEqual({ ok: true, limits: { approval_limit_minor: 0, approval_currency: "NOK" } });
    expect(parseMembershipLimits({ approval_limit_minor: 250_000, approval_currency: "EUR" })).toMatchObject({ ok: true });
    for (const bad of [
      { approval_limit_minor: 100 }, { approval_currency: "NOK" }, { approval_limit_minor: -1, approval_currency: "NOK" }, { approval_limit_minor: 1.5, approval_currency: "NOK" },
      { approval_limit_minor: Number.MAX_SAFE_INTEGER + 1, approval_currency: "NOK" }, { approval_limit_minor: 1, approval_currency: "nok" }, { approval_limit_minor: 1, approval_currency: "NORWAY" },
      { approval_limit_minor: "100", approval_currency: "NOK" }, { surprise: true }, null, [], "x", 5, undefined
    ]) {
      expect(parseMembershipLimits(bad), JSON.stringify(bad)).toMatchObject({ ok: false, code: "limits_invalid" });
    }
  });

  it("juridisk identitet: valgfrie felt, normalisert navn, registreringsnummer krever jurisdiksjon", () => {
    expect(parseOrgLegalIdentity({})).toEqual({ ok: true, identity: {} });
    expect(parseOrgLegalIdentity({ legal_name: "  Example   Holding  AS ", registration_id: "123 456 789", jurisdiction: "NO" })).toEqual({
      ok: true, identity: { legal_name: "Example Holding AS", registration_id: "123 456 789", jurisdiction: "NO" }
    });
    expect(parseOrgLegalIdentity({ legal_name: "Example AS" })).toEqual({ ok: true, identity: { legal_name: "Example AS" } });
    expect(parseOrgLegalIdentity({ jurisdiction: "SE" })).toEqual({ ok: true, identity: { jurisdiction: "SE" } });
    expect(parseOrgLegalIdentity({ registration_id: "123" })).toMatchObject({ ok: false, code: "legal_identity_invalid" });
    for (const bad of [
      { legal_name: "" }, { legal_name: "x".repeat(201) }, { legal_name: "a\u0000b" }, { legal_name: "a<b>" }, { legal_name: 5 },
      { jurisdiction: "no" }, { jurisdiction: "NOR" }, { jurisdiction: "N" }, { jurisdiction: "N0" },
      { registration_id: "", jurisdiction: "NO" }, { registration_id: "x".repeat(41), jurisdiction: "NO" }, { registration_id: "a;b", jurisdiction: "NO" }, { registration_id: "æøå", jurisdiction: "NO" },
      { unknown: 1 }, null, [], "x"
    ]) {
      expect(parseOrgLegalIdentity(bad), JSON.stringify(bad)).toMatchObject({ ok: false, code: "legal_identity_invalid" });
    }
    expect(parseOrgLegalIdentity({ legal_name: "x".repeat(200) })).toMatchObject({ ok: true });
    expect(parseOrgLegalIdentity({ registration_id: "x".repeat(40), jurisdiction: "NO" })).toMatchObject({ ok: true });
  });

  it("kontrolltegn (fiks-runde 1, F4): HELE C0 (U+0000-001F), DEL og C1 (U+007F-009F) avvises i juridisk navn og årsak - samme sett som databasens [[:cntrl:]] - mens grensene U+0020, U+007E og U+00A0 og norske bokstaver er lov", () => {
    const controls: number[] = [];
    for (let codePoint = 0; codePoint <= 0x9f; codePoint += 1) {
      if (codePoint >= 0x20 && codePoint < 0x7f) continue;
      controls.push(codePoint);
    }
    expect(controls).toHaveLength(32 + 33); // C0 (32) + DEL og C1 (1 + 32)
    for (const codePoint of controls) {
      const ch = String.fromCodePoint(codePoint);
      const label = `U+${codePoint.toString(16).padStart(4, "0")}`;
      expect(parseOrgLegalIdentity({ legal_name: `a${ch}b` }), `${label} i juridisk navn`).toMatchObject({ ok: false, code: "legal_identity_invalid" });
      expect(normalizeOrgReason(`a${ch}b`), `${label} i årsak`).toMatchObject({ ok: false, code: "reason_invalid" });
    }
    // U+0085 (NEL) er nettopp tegnet TS tidligere slapp gjennom mens databasen avviste det (rå 23514)
    expect(parseOrgLegalIdentity({ legal_name: "Eksempel\u0085AS" })).toEqual({ ok: false, code: "legal_identity_invalid" });
    for (const fine of ["Eksempel & Sønner AS (avd. 1)", "ÆØÅ æøå", "a~b", "a b", "a b"]) {
      expect(parseOrgLegalIdentity({ legal_name: fine }), `«${fine}» i juridisk navn`).toMatchObject({ ok: true });
      expect(normalizeOrgReason(fine), `«${fine}» i årsak`).toMatchObject({ ok: true });
    }
  });

  it("eierskapsrelasjon: lik eier (eller ingen oppgitt eier) = owner_controlled; en ANNEN person = external", () => {
    expect([...ORG_OWNERSHIP_RELATIONS]).toEqual(["owner_controlled", "external"]);
    expect(deriveOrgOwnershipRelation("person-a", undefined)).toBe("owner_controlled");
    expect(deriveOrgOwnershipRelation("person-a", "person-a")).toBe("owner_controlled");
    expect(deriveOrgOwnershipRelation("person-a", "person-b")).toBe("external");
    expect(deriveOrgOwnershipRelation("person-a", "Person-A")).toBe("external"); // streng sammenligning (ingen case-folding)
    expect(deriveOrgOwnershipRelation("person-a", "person-a ")).toBe("external");
    expect(deriveOrgOwnershipRelation("person-a", "")).toBe("external"); // en tom streng er ikke «ingen»: fail closed
  });
});

describe("F: en EKSTERN tenant kan aldri stå i owner_tenants", () => {
  it("violations: kun ekstern ∩ owner_tenants, i owner_tenants-rekkefølge, uten duplikater", () => {
    expect(externalOwnerTenantViolations(["t-own", "t-x", "t-own-2"], ["t-x", "t-y"])).toEqual(["t-x"]);
    expect(externalOwnerTenantViolations(["t-a", "t-b", "t-a"], ["t-b", "t-a"])).toEqual(["t-a", "t-b"]);
    expect(externalOwnerTenantViolations(["t-own"], [])).toEqual([]);
    expect(externalOwnerTenantViolations([], ["t-x"])).toEqual([]);
    expect(externalOwnerTenantViolations(["T-X"], ["t-x"])).toEqual([]); // id-er er case-sensitive (som i databasen)
  });

  it("assert: feiler lukket med tydelig melding som navngir tenanten og nøkkelen, aldri verdier utover id-ene", () => {
    expect(() => assertNoExternalTenantInOwnerTenants(["t-own"], ["t-x"])).not.toThrow();
    expect(() => assertNoExternalTenantInOwnerTenants(["t-own", "t-x"], ["t-x"])).toThrow(ExternalTenantInOwnerTenantsError);
    try {
      assertNoExternalTenantInOwnerTenants(["t-own", "t-x", "t-y"], ["t-y", "t-x"]);
      expect.unreachable("skulle kastet");
    } catch (err) {
      expect(err).toBeInstanceOf(ExternalTenantInOwnerTenantsError);
      const e = err as ExternalTenantInOwnerTenantsError;
      expect(e.code).toBe("external_tenant_in_owner_tenants");
      expect(e.tenants).toEqual(["t-x", "t-y"]);
      expect(e.message).toContain("JARVIS_OWNER_EXTRA_TENANTS");
      expect(e.message).toContain("t-x");
      expect(e.message).toContain("t-y");
      expect(e.message).toMatch(/ekstern/i);
    }
  });
});
