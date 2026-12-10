import { describe, expect, it } from "vitest";
import {
  MEASURED_AGE_PHASES, MEASURED_AGE_RISK_CLASSES, MEASURED_AGE_STATUSES, applyMeasuredAge, assessCredential, isMeasuredCredentialAge,
  type CredentialKind, type CredentialState, type MeasuredAgePhase, type MeasuredAgeStatus, type MeasuredCredentialAge
} from "../src/evolution/credentials.ts";

/**
 * WP-MC5b (K6): EV-17 far en kilde for MALT alder (`CredentialAgeSource`) uten at `assessCredential` er endret. `applyMeasuredAge` oversetter en maling til `expires_at`; for en ref UTEN maling er resultatet det UENDREDE tilstandsobjektet
 * (differensialet), og for en ref MED maling gir `assessCredential` (uendret) helsen som svarer til rotasjonsstatusen: ok -> ok, due_soon -> expiring_soon, overdue/stale -> expired, special -> ok, pa-krevd/pagaende rotasjon -> expired.
 */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const KINDS: readonly CredentialKind[] = ["short_lived_token", "oauth", "api_key", "root"];
const state = (over: Partial<CredentialState> = {}): CredentialState => ({
  ref: "github", kind: "api_key", expires_at: null, last_refresh_ok: null, scopes_granted: [], scopes_required: [], revoked: false, ...over
});

function age(over: Partial<MeasuredCredentialAge> = {}): MeasuredCredentialAge {
  return { ref: "github", status: "ok", phase: "none", risk_class: "C", age_days: 10, max_age_days: 90, deadline: iso(NOW.getTime() + 80 * DAY), soon_hours: 14 * 24, rows: 1, ...over };
}
/** En konsistent maling for en status (slik kilden i core bygger den): fristen ligger der statusen forutsetter. */
function ageFor(status: MeasuredAgeStatus, phase: MeasuredAgePhase = "none", ref = "github"): MeasuredCredentialAge {
  const soon = 14 * 24;
  switch (status) {
    case "ok": return age({ ref, status, phase, deadline: iso(NOW.getTime() + 40 * DAY) });
    case "due_soon": return age({ ref, status, phase, age_days: 80, deadline: iso(NOW.getTime() + 10 * DAY), soon_hours: soon });
    case "overdue": return age({ ref, status, phase, age_days: 100, deadline: iso(NOW.getTime() - 10 * DAY) });
    case "stale": return age({ ref, status, phase, age_days: 400, deadline: iso(NOW.getTime() - 200 * DAY) });
    case "special": return age({ ref, status, phase, risk_class: "special", age_days: null, max_age_days: null, deadline: null });
  }
}

describe("isMeasuredCredentialAge: strenge former (en kilde som svarer feil gir aldri en fabrikkert alder)", () => {
  it("godtar en gyldig maling for hver status og en stale maling uten frist (baselinen kan ikke males)", () => {
    for (const s of MEASURED_AGE_STATUSES) expect(isMeasuredCredentialAge(ageFor(s)), s).toBe(true);
    expect(isMeasuredCredentialAge(age({ status: "stale", deadline: null, age_days: null }))).toBe(true);
    for (const p of MEASURED_AGE_PHASES) expect(isMeasuredCredentialAge(age({ phase: p })), p).toBe(true);
    for (const c of MEASURED_AGE_RISK_CLASSES.filter((x) => x !== "special")) expect(isMeasuredCredentialAge(age({ risk_class: c })), c).toBe(true);
  });

  const bad: Array<[string, unknown]> = [
    ["null", null], ["streng", "x"], ["liste", []], ["tomt objekt", {}],
    ["ref tom", age({ ref: "" })], ["ref for lang", age({ ref: "a".repeat(121) })], ["ref er tall", { ...age(), ref: 5 }],
    ["status ukjent", { ...age(), status: "fine" }], ["fase ukjent", { ...age(), phase: "later" }], ["klasse ukjent", { ...age(), risk_class: "E" }],
    ["age_days negativ", age({ age_days: -1 })], ["age_days ikke heltall", age({ age_days: 1.5 })], ["age_days NaN", age({ age_days: Number.NaN })], ["age_days for stor", age({ age_days: 1_000_001 })],
    ["max_age_days 0", age({ max_age_days: 0 })], ["max_age_days for stor", age({ max_age_days: 3651 })], ["max_age_days ikke heltall", age({ max_age_days: 90.5 })],
    ["frist ikke ISO", age({ deadline: "i morgen" })], ["frist uten Z", age({ deadline: "2026-12-01T12:00:00" })], ["frist er Date", { ...age(), deadline: NOW }],
    ["soon_hours 0", age({ soon_hours: 0 })], ["soon_hours for stor", age({ soon_hours: 87_601 })], ["soon_hours ikke heltall", age({ soon_hours: 1.5 })],
    ["rows 0", age({ rows: 0 })], ["rows for stor", age({ rows: 100_001 })], ["rows ikke heltall", age({ rows: 1.5 })],
    ["special status med kalenderklasse", age({ status: "special", deadline: null, max_age_days: null, age_days: null })],
    ["special klasse med kalenderstatus", age({ risk_class: "special" })],
    // reglene om klasse <-> status alene (de andre feltene er konsistente med den ENE vinkelen, sa bare klasse/status-regelen kan avvise dem)
    ["special klasse med kalenderstatus og tomme kalenderfelt", age({ risk_class: "special", status: "ok", max_age_days: null, deadline: null, age_days: null })],
    ["kalenderklasse med status special og fulle kalenderfelt", age({ status: "special" })],
    ["special med frist", age({ status: "special", risk_class: "special", deadline: iso(NOW.getTime()), max_age_days: null, age_days: null })],
    ["special med maks-alder", age({ status: "special", risk_class: "special", deadline: null, max_age_days: 90, age_days: null })],
    ["special med alder", age({ status: "special", risk_class: "special", deadline: null, max_age_days: null, age_days: 5 })],
    ["kalender uten maks-alder", age({ max_age_days: null })],
    ["ok uten frist", age({ status: "ok", deadline: null })], ["overdue uten frist", age({ status: "overdue", deadline: null })], ["due_soon uten frist", age({ status: "due_soon", deadline: null })]
  ];
  for (const [name, value] of bad) it(`avviser: ${name}`, () => expect(isMeasuredCredentialAge(value)).toBe(false));
});

describe("applyMeasuredAge: DIFFERENSIAL for refs uten maling (EV-17 er uendret)", () => {
  it("uten maling: samme objekt, standardvindu (soon_hours null), og assessCredential gir NOYAKTIG det samme som for", () => {
    const expiries: Array<string | null> = [null, iso(NOW.getTime() - DAY), iso(NOW.getTime() + 2 * HOUR), iso(NOW.getTime() + 30 * DAY)];
    let checked = 0;
    for (const kind of KINDS) for (const expires_at of expiries) for (const last_refresh_ok of [null, true, false]) for (const revoked of [false, true]) {
      for (const [granted, required] of [[[], []], [["a"], ["a"]], [["a"], ["a", "b"]]] as Array<[string[], string[]]>) {
        const s = state({ kind, expires_at, last_refresh_ok, revoked, scopes_granted: granted, scopes_required: required });
        const applied = applyMeasuredAge(s, undefined, NOW);
        expect(applied.state).toBe(s);
        expect(applied.soon_hours).toBeNull();
        expect(assessCredential(applied.state, NOW)).toEqual(assessCredential(s, NOW));
        checked += 1;
      }
    }
    expect(checked).toBe(4 * 4 * 3 * 2 * 3);
  });

  it("en maling for en ANNEN ref, eller med ugyldig form, gir det uendrede objektet (aldri en feilkoblet alder)", () => {
    const s = state();
    expect(applyMeasuredAge(s, ageFor("overdue", "none", "gmail"), NOW)).toEqual({ state: s, soon_hours: null });
    expect(applyMeasuredAge(s, ageFor("overdue", "none", "gmail"), NOW).state).toBe(s);
    expect(applyMeasuredAge(s, { ...ageFor("overdue"), status: "fine" } as unknown as MeasuredCredentialAge, NOW).state).toBe(s);
    expect(applyMeasuredAge(s, { ...ageFor("overdue"), deadline: "snart" } as unknown as MeasuredCredentialAge, NOW).state).toBe(s);
    expect(applyMeasuredAge(s, null as unknown as MeasuredCredentialAge, NOW).state).toBe(s);
  });
});

describe("applyMeasuredAge: helsen svarer til rotasjonsstatusen (alle kinds)", () => {
  const expected: Record<MeasuredAgeStatus, string> = { ok: "ok", due_soon: "expiring_soon", overdue: "expired", stale: "expired", special: "ok" };
  for (const kind of KINDS) {
    for (const status of MEASURED_AGE_STATUSES) {
      it(`${kind} + ${status} -> ${expected[status]}`, () => {
        const a = ageFor(status);
        const applied = applyMeasuredAge(state({ kind }), a, NOW);
        expect(applied.soon_hours).toBe(a.soon_hours);
        expect(assessCredential(applied.state, NOW, applied.soon_hours ?? undefined).health).toBe(expected[status]);
      });
    }
    for (const phase of ["rotation_required", "rotating"] as const) {
      for (const status of MEASURED_AGE_STATUSES) {
        it(`${kind} + fase ${phase} + ${status} -> expired (hendelsesstyrt krav slar kalenderen)`, () => {
          const applied = applyMeasuredAge(state({ kind }), ageFor(status, phase), NOW);
          expect(assessCredential(applied.state, NOW, applied.soon_hours ?? undefined).health).toBe("expired");
        });
      }
    }
  }

  it("expires_at for overdue/stale/fase er noyaktig ett millisekund for now; special er null; ok er selve fristen", () => {
    const justBefore = iso(NOW.getTime() - 1);
    expect(applyMeasuredAge(state(), ageFor("overdue"), NOW).state.expires_at).toBe(justBefore);
    expect(applyMeasuredAge(state(), ageFor("stale"), NOW).state.expires_at).toBe(justBefore);
    expect(applyMeasuredAge(state(), ageFor("ok", "rotation_required"), NOW).state.expires_at).toBe(justBefore);
    expect(applyMeasuredAge(state(), ageFor("ok", "rotating"), NOW).state.expires_at).toBe(justBefore);
    expect(applyMeasuredAge(state(), ageFor("special"), NOW).state.expires_at).toBeNull();
    const ok = ageFor("ok");
    expect(applyMeasuredAge(state(), ok, NOW).state.expires_at).toBe(ok.deadline);
    expect(applyMeasuredAge(state(), ageFor("due_soon"), NOW).state.expires_at).toBe(ageFor("due_soon").deadline);
  });

  it("stale uten frist (baselinen kan ikke males) er utlopt: verste antakelse, aldri ok", () => {
    const a = age({ status: "stale", deadline: null, age_days: null });
    const applied = applyMeasuredAge(state(), a, NOW);
    expect(applied.state.expires_at).toBe(iso(NOW.getTime() - 1));
    expect(assessCredential(applied.state, NOW, applied.soon_hours ?? undefined).health).toBe("expired");
  });

  it("GRENSEN alder = maks (frist = na) er fortsatt expiring_soon, som i rotationStatus: fristen settes aldri for now", () => {
    const edge = age({ status: "due_soon", age_days: 90, deadline: iso(NOW.getTime()) });
    const applied = applyMeasuredAge(state(), edge, NOW);
    expect(Date.parse(applied.state.expires_at as string)).toBe(NOW.getTime() + 1);
    expect(assessCredential(applied.state, NOW, applied.soon_hours ?? undefined).health).toBe("expiring_soon");
    // en frist som alt har passert (inkonsistent maling) heves til now+1, ikke til en fortid
    const past = applyMeasuredAge(state(), age({ status: "due_soon", deadline: iso(NOW.getTime() - 5 * DAY) }), NOW);
    expect(Date.parse(past.state.expires_at as string)).toBe(NOW.getTime() + 1);
  });

  it("varselvinduet er risikoklassens (soon_hours), ikke de faste 24 timene: 10 dager for fristen er expiring_soon for et 14-dagers vindu, men ok med standardvinduet", () => {
    const a = ageFor("due_soon");
    const applied = applyMeasuredAge(state(), a, NOW);
    expect(assessCredential(applied.state, NOW, applied.soon_hours ?? undefined).health).toBe("expiring_soon");
    expect(assessCredential(applied.state, NOW).health).toBe("ok");
  });

  it("api_key/oauth som er utlopt gir owner_alert (ingen auto-fornyelse); short_lived_token gir refresh_in_scope (uendret EV-17-regel)", () => {
    const o = ageFor("overdue");
    const key = applyMeasuredAge(state({ kind: "api_key" }), o, NOW);
    expect(assessCredential(key.state, NOW)).toMatchObject({ health: "expired", auto_action: "none", needs: "owner_alert" });
    const tok = applyMeasuredAge(state({ kind: "short_lived_token" }), o, NOW);
    expect(assessCredential(tok.state, NOW)).toMatchObject({ health: "expired", auto_action: "refresh_in_scope", needs: "none" });
  });

  it("refresh_failing og scope_shortfall vinner fortsatt (maalt alder overstyrer ikke en annen feiltilstand)", () => {
    const o = ageFor("overdue");
    const failing = applyMeasuredAge(state({ last_refresh_ok: false }), o, NOW);
    expect(assessCredential(failing.state, NOW).health).toBe("refresh_failing");
    const shortfall = applyMeasuredAge(state({ scopes_required: ["x"] }), o, NOW);
    expect(assessCredential(shortfall.state, NOW).health).toBe("scope_shortfall");
    const revoked = applyMeasuredAge(state({ revoked: true }), o, NOW);
    expect(assessCredential(revoked.state, NOW).health).toBe("revoked");
  });
});

describe("applyMeasuredAge: en egen frist beholdes nar den er kortere (den korteste vinner)", () => {
  it("egen frist FOR den malte beholdes; en SENERE egen frist byttes ut; special beholder egen frist", () => {
    const own = iso(NOW.getTime() + 2 * DAY);
    const measuredLater = ageFor("ok"); // 40 dager
    expect(applyMeasuredAge(state({ expires_at: own }), measuredLater, NOW).state.expires_at).toBe(own);
    const ownLater = iso(NOW.getTime() + 90 * DAY);
    expect(applyMeasuredAge(state({ expires_at: ownLater }), measuredLater, NOW).state.expires_at).toBe(measuredLater.deadline);
    expect(applyMeasuredAge(state({ expires_at: own }), ageFor("special"), NOW).state.expires_at).toBe(own);
    expect(applyMeasuredAge(state({ expires_at: own }), ageFor("overdue"), NOW).state.expires_at).toBe(iso(NOW.getTime() - 1));
  });
});

describe("applyMeasuredAge: ren (muterer aldri input)", () => {
  it("frosne objekter endres ikke, og resultatet er et nytt objekt kun nar det finnes en maling", () => {
    const s = Object.freeze(state({ scopes_granted: Object.freeze([]) as unknown as string[], scopes_required: Object.freeze([]) as unknown as string[] }));
    const a = Object.freeze(ageFor("overdue"));
    const out = applyMeasuredAge(s, a, NOW);
    expect(out.state).not.toBe(s);
    expect(s.expires_at).toBeNull();
    expect(out.state.ref).toBe("github");
    expect(Object.isFrozen(out.state)).toBe(false);
  });
});
