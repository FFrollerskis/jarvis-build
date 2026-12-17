import { describe, expect, it } from "vitest";
import { revocationAwareSecrets, secretPresenceOf, type SecretProvider } from "@jarvis/tool-gateway";

/**
 * WP-SECFIX3 (L1 b): den revokasjonsbevisste leseren rundt hemmelighetsleseren i api og worker. En tilbakekalt ref leser som fraværende (fail-closed), presence/has/health er uendret, den interne selvgjenopprettings-refen er unntatt.
 */

function inner(values: Record<string, string>, extra: Partial<SecretProvider> = {}): SecretProvider & { reads: string[] } {
  const reads: string[] = [];
  return { name: "inner", reads, get: async (ref: string) => { reads.push(ref); return values[ref] ?? null; }, ...extra };
}

function controlsOf(revoked: Set<string>) {
  return { isRevokedDurable: async (ref: string) => revoked.has(ref) };
}

describe("revocationAwareSecrets", () => {
  it("åpen ref: verdien leses uendret; navnet videresendes", async () => {
    const source = inner({ JARVIS_TEST_REF_A: "verdi-a" });
    const reader = revocationAwareSecrets(source, controlsOf(new Set()));
    expect(reader.name).toBe("inner");
    expect(await reader.get("JARVIS_TEST_REF_A")).toBe("verdi-a");
  });

  it("tilbakekalt ref: leser som fraværende og kilden spørres ALDRI (verdien materialiseres ikke)", async () => {
    const source = inner({ JARVIS_TEST_REF_A: "verdi-a" });
    const reader = revocationAwareSecrets(source, controlsOf(new Set(["JARVIS_TEST_REF_A"])));
    expect(await reader.get("JARVIS_TEST_REF_A")).toBeNull();
    expect(source.reads).toEqual([]);
  });

  it("lest live: tilbakekalling etter oppsettet gjelder umiddelbart, og gjenoppretting åpner igjen", async () => {
    const revoked = new Set<string>();
    const reader = revocationAwareSecrets(inner({ JARVIS_TEST_REF_A: "verdi-a" }), controlsOf(revoked));
    expect(await reader.get("JARVIS_TEST_REF_A")).toBe("verdi-a");
    revoked.add("JARVIS_TEST_REF_A");
    expect(await reader.get("JARVIS_TEST_REF_A")).toBeNull();
    revoked.delete("JARVIS_TEST_REF_A");
    expect(await reader.get("JARVIS_TEST_REF_A")).toBe("verdi-a");
  });

  it("fail-closed: en tilbakekallingssjekk som kaster gir fraværende, aldri verdien", async () => {
    const source = inner({ JARVIS_TEST_REF_A: "verdi-a" });
    const reader = revocationAwareSecrets(source, { isRevokedDurable: async () => { throw new Error("db nede"); } });
    expect(await reader.get("JARVIS_TEST_REF_A")).toBeNull();
    expect(source.reads).toEqual([]);
  });

  it("unntatt ref (intern selvgjenoppretting) leses selv om den er tilbakekalt - og sjekken hoppes over", async () => {
    let asked = 0;
    const reader = revocationAwareSecrets(inner({ JARVIS_TEST_INTERN: "intern" }), { isRevokedDurable: async () => { asked += 1; return true; } }, { exemptRefs: ["JARVIS_TEST_INTERN"] });
    expect(await reader.get("JARVIS_TEST_INTERN")).toBe("intern");
    expect(asked).toBe(0);
  });

  it("konnektor-gruppen gjelder lesing: en tilbakekalt refresh-token stopper access-token-lesingen; en nabo uten delt påkrevd ref berøres ikke", async () => {
    const values = { JARVIS_DROPBOX_TOKEN: "a", JARVIS_DROPBOX_REFRESH_TOKEN: "r", JARVIS_EMAIL_TOKEN: "e", JARVIS_GOOGLE_TOKEN: "g", JARVIS_GITHUB_TOKEN: "gh" };
    const revoked = new Set(["JARVIS_DROPBOX_REFRESH_TOKEN"]);
    const reader = revocationAwareSecrets(inner(values), controlsOf(revoked));
    expect(await reader.get("JARVIS_DROPBOX_TOKEN")).toBeNull();
    expect(await reader.get("JARVIS_DROPBOX_REFRESH_TOKEN")).toBeNull();
    expect(await reader.get("JARVIS_EMAIL_TOKEN")).toBe("e");
    revoked.add("JARVIS_GITHUB_APP_PRIVATE_KEY"); // valgfri ref hos github: stopper utstedelsen av installasjonstokenet
    expect(await reader.get("JARVIS_GITHUB_TOKEN")).toBeNull();
    revoked.clear();
    revoked.add("JARVIS_GOOGLE_TOKEN"); // Google-token tilbakekalt: e-post (egen token) berøres ikke
    expect(await reader.get("JARVIS_GOOGLE_TOKEN")).toBeNull();
    expect(await reader.get("JARVIS_EMAIL_TOKEN")).toBe("e");
  });

  it("presence/has/health beskriver KONFIGURASJONEN og påvirkes ikke av en tilbakekalling (visningen sier fortsatt «finnes»)", async () => {
    let hasCalls = 0;
    const source = inner({ JARVIS_TEST_REF_A: "verdi-a" }, { health: "healthy", has: async (ref: string) => { hasCalls += 1; return ref === "JARVIS_TEST_REF_A"; } });
    const reader = revocationAwareSecrets(source, controlsOf(new Set(["JARVIS_TEST_REF_A"])));
    expect(reader.health).toBe("healthy");
    expect(await reader.has?.("JARVIS_TEST_REF_A")).toBe(true);
    expect(hasCalls).toBe(1);
    expect(await secretPresenceOf(reader, "JARVIS_TEST_REF_A")).toBe("present");
    expect(await secretPresenceOf(reader, "JARVIS_TEST_ANNEN")).toBe("absent");
  });

  it("presence uten has/presence i kilden utledes fra kildens get (ikke fra den revokasjonsbevisste get)", async () => {
    const reader = revocationAwareSecrets(inner({ JARVIS_TEST_REF_A: "verdi-a" }), controlsOf(new Set(["JARVIS_TEST_REF_A"])));
    expect(await secretPresenceOf(reader, "JARVIS_TEST_REF_A")).toBe("present");
    expect(await reader.has?.("JARVIS_TEST_REF_A")).toBe(true);
  });

  it("kildens helse følges dynamisk (unavailable -> unknown for fraværende)", async () => {
    let health: "healthy" | "unavailable" = "healthy";
    const source: SecretProvider = { name: "dyn", get: async () => null, get health() { return health; } };
    const reader = revocationAwareSecrets(source, controlsOf(new Set()));
    expect(await secretPresenceOf(reader, "JARVIS_TEST_X")).toBe("absent");
    health = "unavailable";
    expect(await secretPresenceOf(reader, "JARVIS_TEST_X")).toBe("unknown");
  });
});

/**
 * fix1 F2: leseren som kan åpne ved lesefeil (kun nødvarselet). En FEIL i revokasjonslesingen gir verdien; en POSITIV tilbakekalling (en rad som sier tilbakekalt) stopper like fullt. Standardleseren er uendret (fail-closed).
 */
describe("revocationAwareSecrets: failOpenOnError (fix1 F2)", () => {
  const DB_TEXT = "connection terminated unexpectedly: SELECT control_kind FROM owner_control_state";
  const down = { isRevokedDurable: async (): Promise<boolean> => { throw new Error(DB_TEXT); } };
  /** Gruppen til JARVIS_TELEGRAM_TOKEN er {token, chat-id}; hver ref kan svare, kaste eller si tilbakekalt uavhengig. */
  const perRef = (answers: Record<string, boolean | "kaster">) => ({
    isRevokedDurable: async (ref: string): Promise<boolean> => {
      const answer = answers[ref];
      if (answer === "kaster") throw new Error(DB_TEXT);
      return answer === true;
    }
  });

  it("standardleseren: en lesefeil gir null og kilden spørres aldri (uendret), også med flagget uttrykkelig av", async () => {
    for (const options of [{}, { failOpenOnError: false }]) {
      const source = inner({ JARVIS_TEST_REF_A: "verdi-a" });
      const reader = revocationAwareSecrets(source, down, options);
      expect(await reader.get("JARVIS_TEST_REF_A")).toBeNull();
      expect(source.reads).toEqual([]);
    }
  });

  it("failOpenOnError: en lesefeil gir verdien", async () => {
    const source = inner({ JARVIS_TEST_REF_A: "verdi-a" });
    const reader = revocationAwareSecrets(source, down, { failOpenOnError: true });
    expect(await reader.get("JARVIS_TEST_REF_A")).toBe("verdi-a");
    expect(source.reads).toEqual(["JARVIS_TEST_REF_A"]);
  });

  it("failOpenOnError: en POSITIV tilbakekalling stopper fortsatt (null, kilden spørres aldri)", async () => {
    const source = inner({ JARVIS_TEST_REF_A: "verdi-a" });
    const reader = revocationAwareSecrets(source, controlsOf(new Set(["JARVIS_TEST_REF_A"])), { failOpenOnError: true });
    expect(await reader.get("JARVIS_TEST_REF_A")).toBeNull();
    expect(source.reads).toEqual([]);
  });

  it("failOpenOnError: åpen ref gir verdien og observatøren kalles ikke", async () => {
    const events: unknown[] = [];
    const reader = revocationAwareSecrets(inner({ JARVIS_TEST_REF_A: "verdi-a" }), controlsOf(new Set()), { failOpenOnError: true, onCheckError: (event) => events.push(event) });
    expect(await reader.get("JARVIS_TEST_REF_A")).toBe("verdi-a");
    expect(events).toEqual([]);
  });

  it("gruppen: en tilbakekalt ref hos EN i gruppen vinner over en lesefeil hos en annen (begge rekkefølger); kun feil gir verdien", async () => {
    const values = { JARVIS_TELEGRAM_TOKEN: "tok", JARVIS_TELEGRAM_CHAT_ID: "chat" };
    const cases: Array<[Record<string, boolean | "kaster">, string | null]> = [
      [{ JARVIS_TELEGRAM_TOKEN: "kaster", JARVIS_TELEGRAM_CHAT_ID: true }, null],
      [{ JARVIS_TELEGRAM_TOKEN: true, JARVIS_TELEGRAM_CHAT_ID: "kaster" }, null],
      [{ JARVIS_TELEGRAM_TOKEN: "kaster", JARVIS_TELEGRAM_CHAT_ID: "kaster" }, "tok"],
      [{ JARVIS_TELEGRAM_TOKEN: "kaster", JARVIS_TELEGRAM_CHAT_ID: false }, "tok"],
      [{ JARVIS_TELEGRAM_TOKEN: false, JARVIS_TELEGRAM_CHAT_ID: true }, null]
    ];
    for (const [answers, expected] of cases) {
      const reader = revocationAwareSecrets(inner(values), perRef(answers), { failOpenOnError: true });
      expect(await reader.get("JARVIS_TELEGRAM_TOKEN"), JSON.stringify(answers)).toBe(expected);
    }
  });

  it("standardleseren i gruppen: enhver feil eller tilbakekalling gir null (uendret)", async () => {
    const values = { JARVIS_TELEGRAM_TOKEN: "tok", JARVIS_TELEGRAM_CHAT_ID: "chat" };
    for (const answers of [{ JARVIS_TELEGRAM_TOKEN: "kaster", JARVIS_TELEGRAM_CHAT_ID: false }, { JARVIS_TELEGRAM_TOKEN: false, JARVIS_TELEGRAM_CHAT_ID: "kaster" }, { JARVIS_TELEGRAM_TOKEN: true, JARVIS_TELEGRAM_CHAT_ID: false }] as Array<Record<string, boolean | "kaster">>) {
      const reader = revocationAwareSecrets(inner(values), perRef(answers));
      expect(await reader.get("JARVIS_TELEGRAM_TOKEN"), JSON.stringify(answers)).toBeNull();
    }
  });

  it("observatøren får bare ref og failedOpen - aldri feilteksten - og kalles i begge moduser", async () => {
    for (const [failOpenOnError, expectedValue] of [[true, "verdi-a"], [false, null]] as const) {
      const events: unknown[] = [];
      const reader = revocationAwareSecrets(inner({ JARVIS_TEST_REF_A: "verdi-a" }), down, { failOpenOnError, onCheckError: (event) => events.push(event) });
      expect(await reader.get("JARVIS_TEST_REF_A")).toBe(expectedValue);
      expect(events).toEqual([{ ref: "JARVIS_TEST_REF_A", failedOpen: failOpenOnError }]);
      expect(JSON.stringify(events)).not.toContain("terminated");
      expect(JSON.stringify(events)).not.toContain("owner_control_state");
    }
  });

  it("en observatør som kaster endrer aldri utfallet (verken åpen eller lukket)", async () => {
    const boom = (): never => { throw new Error("logg nede"); };
    const open = revocationAwareSecrets(inner({ JARVIS_TEST_REF_A: "verdi-a" }), down, { failOpenOnError: true, onCheckError: boom });
    expect(await open.get("JARVIS_TEST_REF_A")).toBe("verdi-a");
    const closed = revocationAwareSecrets(inner({ JARVIS_TEST_REF_A: "verdi-a" }), down, { onCheckError: boom });
    expect(await closed.get("JARVIS_TEST_REF_A")).toBeNull();
  });

  it("unntatt ref: ingen sjekk og ingen observatør, også med flagget på", async () => {
    const events: unknown[] = [];
    const reader = revocationAwareSecrets(inner({ JARVIS_TEST_INTERN: "intern" }), down, { exemptRefs: ["JARVIS_TEST_INTERN"], failOpenOnError: true, onCheckError: (event) => events.push(event) });
    expect(await reader.get("JARVIS_TEST_INTERN")).toBe("intern");
    expect(events).toEqual([]);
  });

  it("flagget gjelder bare leseren det er satt på (to innpakninger rundt samme kilde oppfører seg ulikt)", async () => {
    const source = inner({ JARVIS_TEST_REF_A: "verdi-a" });
    const open = revocationAwareSecrets(source, down, { failOpenOnError: true });
    const closed = revocationAwareSecrets(source, down);
    expect(await open.get("JARVIS_TEST_REF_A")).toBe("verdi-a");
    expect(await closed.get("JARVIS_TEST_REF_A")).toBeNull();
  });
});
