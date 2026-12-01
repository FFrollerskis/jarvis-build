import { describe, expect, it } from "vitest";
import {
  EMPIRE_GRANT_MAX_CLOCK_SKEW_MS,
  EMPIRE_GRANT_MAX_TTL_MS,
  ProcessLocalReplayGuard,
  ReplayGuardCapacityError,
  ReplayGuardInputError,
  type ReplayGuard
} from "../src/index.ts";

const T0 = Date.UTC(2026, 10, 26, 12, 0, 0, 0);
const jti = (n: number): string => `jti-replay-test-${String(n).padStart(8, "0")}`;

describe("K4: ReplayGuard (jti-gjenbruk avvises) - semantikk", () => {
  it("første bruk er fersk, enhver senere bruk av samme jti er replay", () => {
    const guard = new ProcessLocalReplayGuard();
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, T0)).toBe("fresh");
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, T0 + 1)).toBe("replayed");
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, T0 + 59_999)).toBe("replayed");
    expect(guard.consume({ jti: jti(2), expires_at_ms: T0 + 60_000 }, T0)).toBe("fresh");
    expect(guard.size).toBe(2);
  });

  it("replay avgjøres av jti alene: samme jti med et ANNET utløp er fortsatt replay", () => {
    const guard = new ProcessLocalReplayGuard();
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 10_000 }, T0)).toBe("fresh");
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 200_000 }, T0 + 1)).toBe("replayed");
    // ...og det opprinnelige (kortere) utløpet er beholdt, ikke forlenget av det andre forsøket.
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 200_000 }, T0 + 10_001)).toBe("fresh");
  });

  it("er atomisk: samtidige forsøk på samme jti gir nøyaktig ÉN fersk", async () => {
    const guard = new ProcessLocalReplayGuard();
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => Promise.resolve().then(() => guard.consume({ jti: jti(7), expires_at_ms: T0 + 60_000 }, T0 + i)))
    );
    expect(results.filter((r) => r === "fresh")).toHaveLength(1);
    expect(results.filter((r) => r === "replayed")).toHaveLength(99);
  });

  it("er atomisk også når kallene går gjennom porttypen med asynkron innpakning", async () => {
    const port: ReplayGuard = new ProcessLocalReplayGuard();
    const results = await Promise.all(
      Array.from({ length: 50 }, async () => {
        await Promise.resolve();
        return port.consume({ jti: jti(8), expires_at_ms: T0 + 60_000 }, T0);
      })
    );
    expect(results.filter((r) => r === "fresh")).toHaveLength(1);
  });

  it("utløpsrydding: utløpte oppføringer fjernes, minnet vokser ikke uten grense", () => {
    const guard = new ProcessLocalReplayGuard({ maxEntries: 1_000 });
    for (let i = 0; i < 500; i += 1) expect(guard.consume({ jti: jti(i), expires_at_ms: T0 + 1_000 }, T0)).toBe("fresh");
    expect(guard.size).toBe(500);
    // 1,5 s senere: en ny oppføring utløser rydding av alle utløpte.
    expect(guard.consume({ jti: jti(9_999), expires_at_ms: T0 + 61_500 }, T0 + 1_500)).toBe("fresh");
    expect(guard.size).toBe(1);
  });

  it("sweep() fjerner kun utløpte (utløp <= nå) og returnerer antallet", () => {
    const guard = new ProcessLocalReplayGuard();
    guard.consume({ jti: jti(1), expires_at_ms: T0 + 1_000 }, T0);
    guard.consume({ jti: jti(2), expires_at_ms: T0 + 2_000 }, T0);
    guard.consume({ jti: jti(3), expires_at_ms: T0 + 3_000 }, T0);
    expect(guard.sweep(T0 + 999)).toBe(0);
    expect(guard.sweep(T0 + 1_000)).toBe(1);
    expect(guard.sweep(T0 + 2_500)).toBe(1);
    expect(guard.size).toBe(1);
  });

  it("avgjørelsen avhenger ikke av når ryddingen sist kjørte: en utløpt (ikke ryddet) oppføring regnes som utløpt", () => {
    const guard = new ProcessLocalReplayGuard({ sweepIntervalMs: 10 * 60_000 });
    guard.consume({ jti: jti(1), expires_at_ms: T0 + 1_000 }, T0);
    // Ingen rydding har skjedd (intervall 10 min), men oppføringen er utløpt: samme jti med nytt utløp er en NY (fersk) bruk.
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 61_000 }, T0 + 1_000)).toBe("fresh");
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 61_000 }, T0 + 1_001)).toBe("replayed");
  });

  it("begrenset størrelse, fail-closed: full tabell kaster og glemmer ALDRI en levende jti (ingen utkasting)", () => {
    const guard = new ProcessLocalReplayGuard({ maxEntries: 3 });
    for (let i = 1; i <= 3; i += 1) expect(guard.consume({ jti: jti(i), expires_at_ms: T0 + 60_000 }, T0)).toBe("fresh");
    expect(() => guard.consume({ jti: jti(4), expires_at_ms: T0 + 60_000 }, T0 + 1)).toThrow(ReplayGuardCapacityError);
    // Angriper forsøkte å presse ut en gammel jti ved å fylle opp: de levende er fortsatt husket.
    for (let i = 1; i <= 3; i += 1) expect(guard.consume({ jti: jti(i), expires_at_ms: T0 + 60_000 }, T0 + 2)).toBe("replayed");
    expect(guard.size).toBe(3);
  });

  it("når tabellen er full men noe har utløpt, ryddes det først og den nye oppføringen slipper inn", () => {
    const guard = new ProcessLocalReplayGuard({ maxEntries: 2 });
    guard.consume({ jti: jti(1), expires_at_ms: T0 + 1_000 }, T0);
    guard.consume({ jti: jti(2), expires_at_ms: T0 + 60_000 }, T0);
    expect(guard.consume({ jti: jti(3), expires_at_ms: T0 + 61_000 }, T0 + 1_000)).toBe("fresh");
    expect(guard.size).toBe(2);
  });

  it("full tabell av UTLØPTE oppføringer: en ny jti slipper inn selv når den periodiske ryddingen ikke har kjørt ennå (ingen unødig kapasitetsfeil) (A-M1/K07)", () => {
    const guard = new ProcessLocalReplayGuard({ maxEntries: 2, sweepIntervalMs: 1_000_000, maxRetentionMs: 100_000 });
    expect(guard.consume({ jti: "jti-capacity-aaaa0001", expires_at_ms: 10_000 }, 1)).toBe("fresh");
    expect(guard.consume({ jti: "jti-capacity-bbbb0002", expires_at_ms: 10_000 }, 2)).toBe("fresh");
    expect(guard.size).toBe(2);
    expect(guard.consume({ jti: "jti-capacity-cccc0003", expires_at_ms: 60_000 }, 50_000)).toBe("fresh");
    expect(guard.size).toBe(1);
  });

  it("negativ klokke avvises både i consume og i sweep (A-M1/R12)", () => {
    const guard = new ProcessLocalReplayGuard();
    expect(() => guard.consume({ jti: "jti-negative-now-0001", expires_at_ms: 10 }, -5)).toThrow(ReplayGuardInputError);
    expect(() => guard.sweep(-1)).toThrow(ReplayGuardInputError);
    expect(guard.size).toBe(0);
  });

  it("avviser ugyldige oppføringer (fail-closed): utløpt, for langt frem, ugyldig jti, ikke-heltall", () => {
    const guard = new ProcessLocalReplayGuard();
    expect(() => guard.consume({ jti: jti(1), expires_at_ms: T0 }, T0)).toThrow(ReplayGuardInputError);
    expect(() => guard.consume({ jti: jti(1), expires_at_ms: T0 - 1 }, T0)).toThrow(ReplayGuardInputError);
    const limit = EMPIRE_GRANT_MAX_TTL_MS + EMPIRE_GRANT_MAX_CLOCK_SKEW_MS;
    expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + limit }, T0)).toBe("fresh");
    expect(() => guard.consume({ jti: jti(2), expires_at_ms: T0 + limit + 1 }, T0)).toThrow(ReplayGuardInputError);
    expect(() => guard.consume({ jti: "kort", expires_at_ms: T0 + 1_000 }, T0)).toThrow(ReplayGuardInputError);
    expect(() => guard.consume({ jti: "jti med mellomrom 0000", expires_at_ms: T0 + 1_000 }, T0)).toThrow(ReplayGuardInputError);
    expect(() => guard.consume({ jti: jti(3), expires_at_ms: T0 + 1_000.5 }, T0)).toThrow(ReplayGuardInputError);
    expect(() => guard.consume({ jti: jti(3), expires_at_ms: T0 + 1_000 }, Number.NaN)).toThrow(ReplayGuardInputError);
    expect(() => guard.consume({ jti: jti(3), expires_at_ms: Number.POSITIVE_INFINITY }, T0)).toThrow(ReplayGuardInputError);
    expect(() => guard.consume(null as never, T0)).toThrow(ReplayGuardInputError);
    expect(guard.size).toBe(1);
  });

  it("jti-er som ligner objektnøkler (constructor, __proto__) er helt vanlige nøkler", () => {
    const guard = new ProcessLocalReplayGuard();
    const hostile = ["constructor-0000000000", "__proto__000000000000", "toString-0000000000"];
    for (const id of hostile) expect(guard.consume({ jti: id, expires_at_ms: T0 + 1_000 }, T0), id).toBe("fresh");
    for (const id of hostile) expect(guard.consume({ jti: id, expires_at_ms: T0 + 1_000 }, T0), id).toBe("replayed");
  });

  describe("A-L2: klokken er ikke nødvendigvis monoton - guarden husker høyeste klokke den har sett (høyvannsmerke) og bruker max(nå, høyvannsmerke)", () => {
    it("A-O1: klokken hopper forbi utløpet og tilbake innen PoP-vinduet: samme jti blir ALDRI fersk igjen (kaster entry_already_expired, ingen ny avvisningsgrunn)", () => {
      const guard = new ProcessLocalReplayGuard();
      const expires = T0 + EMPIRE_GRANT_MAX_TTL_MS;
      expect(guard.consume({ jti: jti(1), expires_at_ms: expires }, T0)).toBe("fresh");
      expect(guard.consume({ jti: jti(1), expires_at_ms: expires }, T0 + 1_000)).toBe("replayed");
      // Klokken hopper forbi utløpet; en annen jti utløser rydding og jti 1 glemmes.
      expect(guard.consume({ jti: jti(2), expires_at_ms: expires + 200_000 }, expires + 1)).toBe("fresh");
      expect(guard.size).toBe(1);
      // Klokken hopper tilbake (NTP-steg): jti 1 er fortsatt utløpt fra guardens ståsted og kan ikke godtas på nytt.
      expect(() => guard.consume({ jti: jti(1), expires_at_ms: expires }, T0 + 2_000)).toThrow(ReplayGuardInputError);
      expect(guard.size).toBe(1);
    });

    it("en klokke som går litt tilbake innen gyldigheten ser fortsatt oppføringene som levende (replay forblir replay)", () => {
      const guard = new ProcessLocalReplayGuard();
      expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, T0 + 10_000)).toBe("fresh");
      expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, T0)).toBe("replayed");
      expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, 0)).toBe("replayed");
      expect(guard.consume({ jti: jti(2), expires_at_ms: T0 + 60_000 }, T0)).toBe("fresh");
    });

    it("sweep() bruker også høyvannsmerket: en sweep med lavere klokke fjerner ikke mer, og en høyere sweep løfter merket for senere consume", () => {
      const guard = new ProcessLocalReplayGuard();
      guard.consume({ jti: jti(1), expires_at_ms: T0 + 1_000 }, T0);
      guard.consume({ jti: jti(2), expires_at_ms: T0 + 5_000 }, T0);
      expect(guard.sweep(T0 + 2_000)).toBe(1);
      expect(guard.sweep(T0)).toBe(0);
      expect(guard.size).toBe(1);
      expect(() => guard.consume({ jti: jti(1), expires_at_ms: T0 + 1_000 }, T0)).toThrow(ReplayGuardInputError);
      // En sweep langt fram løfter merket, så en gammel klokke etterpå avviser det som utløp før merket (fail-closed).
      expect(guard.sweep(T0 + 10_000)).toBe(1);
      expect(() => guard.consume({ jti: jti(3), expires_at_ms: T0 + 9_000 }, T0)).toThrow(ReplayGuardInputError);
      expect(guard.consume({ jti: jti(3), expires_at_ms: T0 + 70_000 }, T0)).toBe("fresh");
    });

    it("kun godkjente kall løfter høyvannsmerket: en ugyldig oppføring med fjern klokke gjør ikke guarden ubrukelig", () => {
      const guard = new ProcessLocalReplayGuard();
      expect(() => guard.consume({ jti: "kort", expires_at_ms: T0 + 1_000 }, T0 + 9_000_000)).toThrow(ReplayGuardInputError);
      expect(() => guard.consume({ jti: jti(1), expires_at_ms: T0 }, T0 + 9_000_000)).toThrow(ReplayGuardInputError);
      expect(() => guard.consume({ jti: jti(1), expires_at_ms: T0 + 10_000_000_000 }, T0 + 9_000_000)).toThrow(ReplayGuardInputError);
      expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, T0)).toBe("fresh");
    });

    it("høyvannsmerket løftes også av et godkjent kall UTEN rydding (rydding har ikke kjørt): en senere, lavere klokke avviser det som utløp før merket", () => {
      const guard = new ProcessLocalReplayGuard({ sweepIntervalMs: 10_000_000 });
      expect(guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, T0)).toBe("fresh");
      expect(guard.consume({ jti: jti(2), expires_at_ms: T0 + 200_000 }, T0 + 100_000)).toBe("fresh");
      expect(guard.size).toBe(2);
      expect(() => guard.consume({ jti: jti(1), expires_at_ms: T0 + 60_000 }, T0 + 101)).toThrow(ReplayGuardInputError);
    });

    it("kapasitetsrydding bruker det justerte tidspunktet: oppføringer som er utløpt etter høyvannsmerket ryddes selv med en klokke som står tilbake", () => {
      const guard = new ProcessLocalReplayGuard({ maxEntries: 2, sweepIntervalMs: 10_000_000 });
      guard.consume({ jti: jti(1), expires_at_ms: T0 + 1_000 }, T0);
      guard.consume({ jti: jti(2), expires_at_ms: T0 + 1_000 }, T0);
      expect(guard.consume({ jti: jti(3), expires_at_ms: T0 + 61_000 }, T0 + 2_000)).toBe("fresh");
      expect(guard.size).toBe(1);
      expect(guard.consume({ jti: jti(4), expires_at_ms: T0 + 61_000 }, T0)).toBe("fresh");
      expect(guard.size).toBe(2);
    });
  });

  it("konstruktøren avviser ugyldige grenser", () => {
    expect(() => new ProcessLocalReplayGuard({ maxEntries: 0 })).toThrow(ReplayGuardInputError);
    expect(() => new ProcessLocalReplayGuard({ maxEntries: 1.5 })).toThrow(ReplayGuardInputError);
    expect(() => new ProcessLocalReplayGuard({ maxEntries: Number.POSITIVE_INFINITY })).toThrow(ReplayGuardInputError);
    expect(() => new ProcessLocalReplayGuard({ sweepIntervalMs: 0 })).toThrow(ReplayGuardInputError);
    expect(() => new ProcessLocalReplayGuard({ maxRetentionMs: -1 })).toThrow(ReplayGuardInputError);
  });
});
