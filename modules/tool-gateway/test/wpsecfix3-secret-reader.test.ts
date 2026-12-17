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
