import { describe, expect, it } from "vitest";
import {
  CONNECTION_STATE_MEASURES, applyConnectionStatus, assessCredential, isMeasuredConnectionStatus,
  type ConnectionStateMeasure, type CredentialKind, type CredentialState, type MeasuredConnectionStatus
} from "../src/evolution/credentials.ts";

/**
 * WP-MC6a (K7, CN5): EV-17 får en kilde for TILKOBLINGSSTATUS (`ConnectionStatusSource`) uten at `assessCredential` er endret. `applyConnectionStatus` oversetter en måling til tilstanden `assessCredential` forstår; for en tilkobling UTEN måling (uregistrert, eller registrert uten
 * noe å melde) er resultatet DET UENDREDE tilstandsobjektet (differensialet: byte-lik atferd før pakken), og for en MED måling gir `assessCredential` (uendret) helsen som svarer til målingen: tilbakekalt uten erstatning -> revoked, utløpt verifisering -> expired, mislykket
 * verifisering og degradert -> refresh_failing.
 */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const HOUR = 3_600_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const KINDS: readonly CredentialKind[] = ["short_lived_token", "oauth", "api_key", "root"];

const state = (over: Partial<CredentialState> = {}): CredentialState => ({
  ref: "slack", kind: "api_key", expires_at: null, last_refresh_ok: null, scopes_granted: ["a"], scopes_required: ["a"], revoked: false, ...over
});
const status = (measure: ConnectionStateMeasure, over: Partial<MeasuredConnectionStatus> = {}): MeasuredConnectionStatus => ({ ref: "slack", measure, connections: 1, ...over });
const deepFreeze = <T extends object>(o: T): T => {
  for (const v of Object.values(o)) if (typeof v === "object" && v !== null) deepFreeze(v as object);
  return Object.freeze(o);
};

describe("isMeasuredConnectionStatus: strenge former (en kilde som svarer feil gir aldri en fabrikkert status)", () => {
  it("godtar hver måling med 1..100000 tilkoblinger", () => {
    for (const m of CONNECTION_STATE_MEASURES) {
      expect(isMeasuredConnectionStatus(status(m)), m).toBe(true);
      expect(isMeasuredConnectionStatus(status(m, { connections: 100_000 })), m).toBe(true);
    }
    expect(CONNECTION_STATE_MEASURES).toEqual(["revoked_without_replacement", "verification_expired", "verification_failed", "degraded"]);
  });

  const bad: Array<[string, unknown]> = [
    ["null", null], ["streng", "x"], ["liste", []], ["tomt objekt", {}], ["undefined", undefined], ["tall", 5],
    ["ref tom", status("degraded", { ref: "" })], ["ref for lang", status("degraded", { ref: "a".repeat(121) })], ["ref er tall", { ...status("degraded"), ref: 5 }],
    ["måling ukjent", { ...status("degraded"), measure: "fine" }], ["måling mangler", { ref: "slack", connections: 1 }], ["måling er objekt", { ...status("degraded"), measure: {} }],
    ["connections 0", status("degraded", { connections: 0 })], ["connections negativ", status("degraded", { connections: -1 })], ["connections ikke heltall", status("degraded", { connections: 1.5 })],
    ["connections NaN", status("degraded", { connections: Number.NaN }), ], ["connections for stor", status("degraded", { connections: 100_001 })], ["connections er tekst", { ...status("degraded"), connections: "1" }]
  ];
  it.each(bad)("avviser: %s", (_name, value) => {
    expect(isMeasuredConnectionStatus(value)).toBe(false);
  });
});

describe("applyConnectionStatus: uten måling er resultatet det UENDREDE objektet (differensialet)", () => {
  it("ingen måling, feil ref eller feil form gir SAMME referanse, og assessCredential gir identisk resultat for alle slags tilkoblinger", () => {
    for (const kind of KINDS) {
      for (const revoked of [false, true]) {
        const s = state({ kind, revoked, expires_at: kind === "root" ? null : iso(NOW.getTime() + 5 * HOUR), last_refresh_ok: kind === "oauth" ? false : null });
        for (const candidate of [undefined, status("degraded", { ref: "other" }), { ref: "slack", measure: "nope", connections: 1 } as unknown as MeasuredConnectionStatus, null as unknown as MeasuredConnectionStatus]) {
          const out = applyConnectionStatus(s, candidate, NOW);
          expect(out, `${kind}:${revoked}`).toBe(s);
          expect(assessCredential(out, NOW)).toEqual(assessCredential(s, NOW));
        }
      }
    }
  });
});

describe("applyConnectionStatus: hver måling gir den helsen EV-17 selv (uendret) forstår", () => {
  it("revoked_without_replacement -> revoked (owner_alert), og en tilbakekalling som allerede finnes svekkes aldri", () => {
    for (const kind of KINDS) {
      const out = applyConnectionStatus(state({ kind }), status("revoked_without_replacement"), NOW);
      expect(out).toEqual(state({ kind, revoked: true }));
      expect(assessCredential(out, NOW)).toMatchObject({ health: "revoked", needs: "owner_alert", auto_action: "none", reasons: ["revoked"] });
      expect(applyConnectionStatus(state({ kind, revoked: true }), status("revoked_without_replacement"), NOW).revoked).toBe(true);
    }
  });

  it("verification_expired -> expires_at ett millisekund før now (utløpt); en KORTERE egen frist beholdes, en lengre/ingen erstattes; ingen rotasjonsutførelse (auto_action none for ikke-kortlevd)", () => {
    const expiredAt = iso(NOW.getTime() - 1);
    expect(applyConnectionStatus(state(), status("verification_expired"), NOW).expires_at).toBe(expiredAt);
    expect(applyConnectionStatus(state({ expires_at: iso(NOW.getTime() + 48 * HOUR) }), status("verification_expired"), NOW).expires_at).toBe(expiredAt);
    const earlier = iso(NOW.getTime() - 10 * HOUR);
    expect(applyConnectionStatus(state({ expires_at: earlier }), status("verification_expired"), NOW).expires_at).toBe(earlier);
    for (const kind of KINDS) {
      const a = assessCredential(applyConnectionStatus(state({ kind }), status("verification_expired"), NOW), NOW);
      expect(a.health, kind).toBe("expired");
      expect(a.auto_action).toBe(kind === "short_lived_token" ? "refresh_in_scope" : "none");
    }
  });

  it("verification_failed og degraded -> refresh_failing (oauth krever menneskelig/ekstern port, øvrige eier-varsel); andre felter er urørt, og inndata muteres aldri", () => {
    for (const measure of ["verification_failed", "degraded"] as const) {
      for (const kind of KINDS) {
        const input = deepFreeze(state({ kind, expires_at: iso(NOW.getTime() + 100 * HOUR) }));
        const out = applyConnectionStatus(input, status(measure), NOW);
        expect(out).toEqual({ ...input, last_refresh_ok: false });
        expect(out).not.toBe(input);
        expect(assessCredential(out, NOW)).toMatchObject({ health: "refresh_failing", needs: kind === "oauth" ? "human_external_gate" : "owner_alert", auto_action: "none" });
      }
    }
  });

  it("revoked slår alt (rekkefølgen i assessCredential er uendret), og en måling endrer aldri ref, art, scopes eller et annet felt enn det den skal", () => {
    const base = state({ kind: "oauth", last_refresh_ok: false, scopes_required: ["x", "y"] });
    const out = applyConnectionStatus(base, status("revoked_without_replacement"), NOW);
    expect(assessCredential(out, NOW).health).toBe("revoked");
    const changed = applyConnectionStatus(base, status("verification_expired"), NOW);
    expect({ ...changed, expires_at: null }).toEqual({ ...base, expires_at: null });
    expect(changed.scopes_required).toEqual(["x", "y"]);
  });
});
