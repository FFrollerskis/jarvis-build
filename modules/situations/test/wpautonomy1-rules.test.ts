import { describe, expect, it } from "vitest";
import { onlyTightens, pickEffectiveBinding, removalWidens, type RemovalRow, type WrittenRow } from "../src/autonomy-scope.ts";
import { DOMAIN_NAME_MAX_LENGTH, isValidDomainName, visibleDomainName } from "../src/domain-name.ts";
import { assertWideningRemoval } from "../src/autonomy-grant-guard.ts";
import { SetSituationAutonomyPolicyInputSchema } from "../src/types.ts";
import type { IdentityContext } from "@jarvis/contracts";

/**
 * WP-AUTONOMY1: rene regler. (1) Domenenavn ved skriving. (2) Hvilke fjerninger som utvider autonomien (motorens egen presedens, før og etter). (3) Hvem som da får gjøre fjerningen.
 */
describe("domenenavn: ingen blanktegn, kontroll- eller usynlige tegn og ikke for langt", () => {
  const space = String.fromCodePoint(0x20);
  const bad = [
    "", `infra${space}`, `${space}infra`, `in${space}fra`, "infra\t", "infra\n", `infra${String.fromCodePoint(0x00a0)}`, `infra${String.fromCodePoint(0x200b)}`,
    `infra${String.fromCodePoint(0x0007)}`, `infra${String.fromCodePoint(0xfeff)}`, `infra${String.fromCodePoint(0xd800)}`, "x".repeat(DOMAIN_NAME_MAX_LENGTH + 1)
  ];

  it("gyldige navn (også norske tegn, bindestrek og maksimal lengde) slipper gjennom; alle de andre avslås", () => {
    for (const ok of ["infra", "home", "hjemmet-ø", "a_b:c", "x".repeat(DOMAIN_NAME_MAX_LENGTH)]) expect(isValidDomainName(ok), ok).toBe(true);
    for (const value of bad) expect(isValidDomainName(value), JSON.stringify(value)).toBe(false);
  });

  it("innsettingsskjemaet for en autonomi-binding har samme regel", () => {
    const input = { domain: "infra", tool_id: "telegram", action: "notify" };
    expect(SetSituationAutonomyPolicyInputSchema.safeParse(input).success).toBe(true);
    for (const domain of ["infra ", "in fra", "infra\n", "*"]) expect(SetSituationAutonomyPolicyInputSchema.safeParse({ ...input, domain }).success, JSON.stringify(domain)).toBe(false);
  });

  it("visningen av et ugyldig navn gjør de usynlige tegnene synlige og kutter lange navn", () => {
    expect(visibleDomainName(`infra${space}`)).toBe("infra<U+0020>");
    expect(visibleDomainName("x".repeat(200)).length).toBeLessThan(70);
    expect(visibleDomainName("infra")).toBe("infra");
  });
});

const DOOR = "home_assistant:door_open_too_long";
const row = (scope_key: string, over: Partial<RemovalRow> = {}): RemovalRow => ({
  scope_key, tool_id: "business", action: "create_followup", parameters: { title: "a" }, active: true, max_acts_per_day: 10, expires_ms: null, remaining_today: 10, ...over
});

describe("removalWidens: fjerningen gir en situasjon MER autonomi enn før", () => {
  const widens = (rows: RemovalRow[], removed = `rule:${DOOR}`): boolean => removalWidens(rows, removed, "home");
  // uten domenebred rad er det kategoribindingen regelen faller tilbake til
  const fallback = (over: Partial<RemovalRow> = {}): RemovalRow => row("category:opening", over);

  it("under en domenebred rad regnes fjerningen av en regel- eller kategoribinding ALLTID som utvidelse, også når den brede er avslått eller utløpt", () => {
    expect(widens([row("*"), row(`rule:${DOOR}`, { active: false })])).toBe(true);
    expect(widens([row("*"), row("category:opening", { active: false })], "category:opening")).toBe(true);
    // den brede er av eller utløpt nå, men kan slås på igjen: da må unntaket fortsatt stå
    expect(widens([row("*", { active: false }), row(`rule:${DOOR}`, { active: false })])).toBe(true);
    expect(widens([row("*", { active: false }), row(`rule:${DOOR}`)])).toBe(true);
    // også et unntak som ikke skiller seg fra den brede
    expect(widens([row("*"), row(`rule:${DOOR}`)])).toBe(true);
    // en fjerning av noe som ikke finnes endrer ingenting
    expect(widens([row("*")])).toBe(false);
    expect(widens([row("*")], "category:opening")).toBe(false);
  });

  it("uten bred rad: et annet mål, andre parametre, høyere tak, senere eller intet utløp, eller mer igjen i dag ved tilbakefallet", () => {
    for (const exception of [
      { tool_id: "telegram" }, { action: "annen" }, { parameters: { title: "b" } }, { max_acts_per_day: 1, remaining_today: 1 }, { expires_ms: 1_000 }, { remaining_today: 0 }, { active: false }
    ] as const) {
      expect(widens([fallback(), row(`rule:${DOOR}`, exception)]), JSON.stringify(exception)).toBe(true);
    }
    expect(widens([fallback({ expires_ms: 2_000 }), row(`rule:${DOOR}`, { expires_ms: 1_000 })])).toBe(true);
    expect(widens([fallback({ max_acts_per_day: 11, remaining_today: 11 }), row(`rule:${DOOR}`)])).toBe(true);
    // høyere tak gjelder fra i morgen, selv om tilbakefallet har MINDRE igjen i dag
    expect(widens([fallback({ max_acts_per_day: 20, remaining_today: 3 }), row(`rule:${DOOR}`)])).toBe(true);
  });

  it("uten bred rad: innsnevrende og nøytrale fjerninger er ikke utvidelser", () => {
    // ingenting å falle tilbake til: etter fjerningen utføres ingenting
    expect(widens([row(`rule:${DOOR}`)])).toBe(false);
    // tilbakefallet er avslått: etter fjerningen utføres fortsatt ingenting
    expect(widens([fallback({ active: false }), row(`rule:${DOOR}`)])).toBe(false);
    // samme mål, samme vilkår
    expect(widens([fallback(), row(`rule:${DOOR}`)])).toBe(false);
    // tilbakefallet er strammere (lavere tak, tidligere utløp, mindre igjen)
    expect(widens([fallback({ max_acts_per_day: 2, remaining_today: 2, expires_ms: 1_000 }), row(`rule:${DOOR}`)])).toBe(false);
    // begge har utløp i samme øyeblikk
    expect(widens([fallback({ expires_ms: 1_000 }), row(`rule:${DOOR}`, { expires_ms: 1_000 })])).toBe(false);
  });

  it("parametrene sammenlignes kanonisk (nøkkelrekkefølgen teller ikke) og kun domenets egne regler vurderes", () => {
    expect(widens([fallback({ parameters: { a: "1", b: "2" } }), row(`rule:${DOOR}`, { parameters: { b: "2", a: "1" } })])).toBe(false);
    // en rad for en regel utenfor domenet påvirker ingen situasjon i domenet
    expect(removalWidens([row("*"), row("rule:incident:incident_active", { active: false })], "rule:incident:incident_active", "home")).toBe(false);
    expect(removalWidens([row("*"), row("rule:incident:incident_active", { active: false })], "rule:incident:incident_active", "infra")).toBe(true);
  });

  it("vurderingen bruker motorens egen presedens", () => {
    const rows = [row("*"), row(`rule:${DOOR}`, { active: false })];
    expect(pickEffectiveBinding(rows, DOOR)).toEqual({ kind: "none", reason: "specific_binding_inactive" });
    expect(pickEffectiveBinding([rows[0]!], DOOR).kind).toBe("binding");
  });
});

describe("onlyTightens: skrivingen av en rad strammer bare inn (en brems)", () => {
  const written = (over: Partial<WrittenRow> = {}): WrittenRow => ({ enabled: true, tool_id: "business", action: "create_followup", parameters: { a: "1", b: "2" }, max_acts_per_day: 5, expires_at: "2030-01-01T00:00:00Z", ...over });

  it("en avslått rad utfører ingenting: alltid en innstramming, også uten rad fra før og med nytt mål", () => {
    expect(onlyTightens(null, written({ enabled: false }))).toBe(true);
    expect(onlyTightens(written({ enabled: false }), written({ enabled: false, tool_id: "telegram", max_acts_per_day: 100, expires_at: null }))).toBe(true);
  });

  it("uendret mål og parametre med samme eller lavere tak og samme eller tidligere utløp strammer inn; databasens `Date` leses likt", () => {
    const before = written({ expires_at: new Date("2030-01-01T00:00:00Z") });
    for (const after of [written(), written({ parameters: { b: "2", a: "1" } }), written({ max_acts_per_day: 4 }), written({ expires_at: "2029-01-01T00:00:00Z" })]) expect(onlyTightens(before, after)).toBe(true);
    expect(onlyTightens(written({ expires_at: null }), written())).toBe(true);
    expect(onlyTightens(written({ expires_at: null }), written({ expires_at: null }))).toBe(true);
  });

  it("alt annet utvider: ny rad, avslått rad slås på, annet mål, høyere tak, senere eller intet utløp", () => {
    expect(onlyTightens(null, written())).toBe(false);
    expect(onlyTightens(written({ enabled: false }), written())).toBe(false);
    for (const after of [written({ tool_id: "telegram" }), written({ action: "assign_open_loop" }), written({ parameters: { a: "1" } }), written({ max_acts_per_day: 6 }), written({ expires_at: "2031-01-01T00:00:00Z" }), written({ expires_at: null })]) {
      expect(onlyTightens(written(), after), JSON.stringify(after)).toBe(false);
    }
  });
});

describe("assertWideningRemoval: samme myndighet som å gi", () => {
  const identity = (extra: Partial<IdentityContext> = {}): IdentityContext => ({ person_id: "p1", tenant_id: "t1", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed", ...extra });
  const run = (who: IdentityContext | undefined, options: Partial<{ modelServed: boolean; requireStepUp: boolean }> = {}, actor = "p1") => () => assertWideningRemoval(who, actor, { modelServed: false, requireStepUp: true, ...options });

  it("eieren fra en signert skriftlig flate slipper gjennom; delegat, annen person, manglende identitet og modell nektes", () => {
    expect(run(identity())).not.toThrow();
    expect(run(undefined)).toThrow("widening_refused:identity_missing");
    expect(run(identity({ person_id: "p2" }))).toThrow("widening_refused:identity_mismatch");
    expect(run(identity({ delegation_id: "d" }))).toThrow("widening_refused:delegated_identity");
    expect(run(identity(), { modelServed: true })).toThrow("widening_refused:model_origin");
  });

  it("step-up kreves der kanalbindingen håndheves; uten håndheving gjelder resten uendret", () => {
    expect(run(identity({ channel: "voice" }))).toThrow("widening_refused:step_up_required:channel_voice_not_allowed");
    expect(run(identity({ auth_strength: "active" }))).toThrow("widening_refused:step_up_required:signed_device_session");
    expect(run(identity({ channel: "voice", auth_strength: "active" }), { requireStepUp: false })).not.toThrow();
    expect(run(identity({ delegation_id: "d" }), { requireStepUp: false })).toThrow("delegated_identity");
    expect(run(identity(), { requireStepUp: false, modelServed: true })).toThrow("model_origin");
  });
});
