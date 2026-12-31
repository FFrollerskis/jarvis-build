import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * D-396 (JARVIS-096/093): test-/fake-implementasjoner skal ikke vokse stille inn i produksjonsflaten.
 *  A. health/vision-barrels re-eksporterer ikke `fake-source.ts` (JARVIS-093),
 *  B. BASELINE over eksporterte `Fake*`/`Scripted*`/`InMemory*`/`Mock*`/`ProcessLocal*`-klasser i `src/` - en NY slik klasse må legges til her med begrunnelse
 *     (og vurderes mot om den heller bør ligge under test/). Baselinen kan bare krympe. (`ProcessLocal*` er prefikset for prosess-lokale referanseimplementasjoner bak en
 *     port; MCE0 brukte det i stedet for `InMemory*`, så vakten ble stille. Fiks-runde 1, B-L6: prefikset er nå med.)
 *  C. Referanseimplementasjoner som BEVISST ikke har et av prefiksene over er navngitt her og må fortsatt finnes (en omdøping eller sletting er en bevisst endring).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "test" || entry === ".git") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.ts$/.test(entry) && !entry.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const BASELINE: Record<string, string> = {
  "modules/core/src/services/device-service.ts#FakePushAdapter": "push-adapter uten leverandør (lokal/dev) - bak PushAdapter-grensesnittet",
  // WP-MC4b fiks-runde 1 (review A, MEDIUM-0): de fire recovery-fakene er TEST-SUPPORT bak underbanen `@jarvis/core/testing` (`modules/core/package.json` eksporterer `./testing`; de er IKKE med i produksjonsbarrelen `src/index.ts`). De deles av core- og apps/api-testene og kan
  // derfor ikke ligge under `test/` i én pakke. Ingen av dem kan nås fra produksjonskode: oppstarten bruker `UnavailableIdentityRecoveryPort`, `PgRecoveryContactSource`, `ProviderRecoverySecretReader` og de ekte MC-13a-transportene (vakt: `wpmc4b-startup-wiring.test.ts`).
  "modules/core/src/testing/recovery-fakes.ts#FakeIdentityRecoveryPort": "test-support bak @jarvis/core/testing: IdP-passnøkkelporten (EXTERNAL i produksjon: `UnavailableIdentityRecoveryPort`); ikke i produksjonsbarrelen",
  "modules/core/src/testing/recovery-fakes.ts#FakeRecoveryContactSource": "test-support bak @jarvis/core/testing: mottakerkilden for recovery-testene (produksjon: `PgRecoveryContactSource`); ikke i produksjonsbarrelen",
  "modules/core/src/testing/recovery-fakes.ts#FakeRecoverySecretReader": "test-support bak @jarvis/core/testing: hemmelighetsleseren for kontaktpekerne (produksjon: `ProviderRecoverySecretReader`); ikke i produksjonsbarrelen",
  "modules/core/src/testing/recovery-fakes.ts#FakeRecoveryTransport": "test-support bak @jarvis/core/testing: varslingstransporten for recovery-testene (produksjon: MC-13a-transportene); ikke i produksjonsbarrelen",
  "modules/health/src/fake-source.ts#FakeHealthMetricSource": "test-/dev-kilde; IKKE i barrel (importeres direkte i tester)",
  "modules/vision/src/fake-source.ts#FakeVisionEventSource": "test-/dev-kilde; IKKE i barrel (importeres direkte i tester)",
  "modules/policy/src/nonce-store.ts#InMemoryNonceStore": "referanseimplementasjon av NonceStore (produksjon bruker Pg-varianten)",
  "modules/policy/src/device-registry.ts#InMemoryDeviceRegistry": "referanseimplementasjon av DeviceRegistry (produksjon bruker Pg-varianten)",
  // WP-MC7 fiks-runde 1 (A-F5): ingen rader for authority v2-portenes minneimplementasjoner. De ligger i `modules/policy/test/support/authority-v2-in-memory.ts` (ikke i `src/`, ikke i barrelen): `FakeSecondDeviceVerifier` godtar ALT bevis som standard, så den skal aldri kunne nås
  // fra produksjonskode (da ville distinct-device kunne omgås). Baselinen er IKKE utvidet for MC-7.
  "modules/tasks/src/coding.ts#ScriptedCodingAgent": "deterministisk kodeagent for tester/dev (produksjon: ClaudeCodeAgent)",
  // WP-JX5a (brief: leverandørport + falsk leverandør, ingen ekte leverandør i del a): den ligger i `src` fordi api-oppstarten konstruerer den ved JARVIS_TELEPHONY_PROVIDER=fake utenfor produksjon; `parseTelephonyConfig` nekter `fake` i produksjon.
  "modules/telephony/src/adapter.ts#FakeTelephonyAdapter": "falsk telefonileverandør (ringer aldri noen): valgbar kun utenfor produksjon (JARVIS_TELEPHONY_PROVIDER=fake); ekte adaptere er en egen, senere pakke",
  "modules/tool-gateway/src/integrations.ts#FakeTransport": "test-transport brukt av mange tester via @jarvis/tool-gateway",
  "modules/tool-gateway/src/github-rate-limit-controller.ts#InMemoryGithubRateLimitStore": "prosess-lokal rate-limit-store (default)",
  "apps/voice-gateway/src/tts.ts#FakeTts": "deterministisk TTS for tester/dev bak SpeechAdapter-grensen",
  "packages/contracts/src/mobility.ts#FakeMobilityAdapter": "dev/test-adapter bak MobilityAdapter",
  "packages/provider-adapters/src/scripted.ts#ScriptedAdapter": "deterministisk modelladapter (tester, `scripted`-provider i mesh)",
  "modules/empire/src/aggregate-cache.ts#ProcessLocalAggregateCache": "referanseimplementasjon av AggregateCacheStore bak porten (MCE3 erstatter den med en varig lagring); pakken er DORMANT uten importør",
  "modules/empire/src/replay-guard.ts#ProcessLocalReplayGuard": "referanseimplementasjon av ReplayGuard bak porten (MCE2 erstatter den med en delt, varig guard); pakken er DORMANT uten importør",
  // WP-SYS1a: `modules/system` er en ren TESTHARNESS (hermetisk fullsystem-kjøring). `FakeWorld` er den lokale fake-verdenen (utgående nettverk går til fakes). Ingen produksjonskode kan referere pakken (`pnpm check:containment`).
  "modules/system/src/world/fake-world.ts#FakeWorld": "testharness (SYS1a): lokal fake-verden for systemflytene; kun for tester, ikke nåbar fra produksjonskode (check:containment)"
};

/** Prosess-lokale referanseimplementasjoner som bevisst IKKE har et fake-prefiks (navnet beskriver hva de er: en tellerbok). Må finnes som eksportert klasse i filen. */
const UNPREFIXED_REFERENCE_IMPLEMENTATIONS: Record<string, string> = {
  "modules/empire/src/epoch-book.ts#EpochBook": "prosess-lokal referanseimplementasjon av EpochSource med bump-API (MCE2 erstatter den med en varig epoketeller); pakken er DORMANT uten importør"
};

describe("fake-/test-implementasjoner i produksjonsflaten", () => {
  it("A: health- og vision-barrel re-eksporterer ikke fake-source", () => {
    for (const m of ["health", "vision"]) {
      const index = readFileSync(join(ROOT, `modules/${m}/src/index.ts`), "utf8");
      expect(index, m).not.toMatch(/export\s+\*\s+from\s+"\.\/fake-source\.ts"/);
    }
  });

  it("B: eksporterte Fake*/Scripted*/InMemory*/Mock*-klasser i src/ er nøyaktig baselinen (ingen nye uten begrunnelse, ingen døde oppføringer)", () => {
    const found: string[] = [];
    for (const root of ["modules", "packages", "apps"]) {
      for (const file of walk(join(ROOT, root))) {
        if (!file.includes(`${"/"}src${"/"}`)) continue;
        const src = readFileSync(file, "utf8");
        for (const m of src.matchAll(/^export\s+(?:abstract\s+)?class\s+((?:Fake|Scripted|InMemory|Mock|ProcessLocal)\w+)/gm)) {
          found.push(`${relative(ROOT, file)}#${m[1]}`);
        }
      }
    }
    expect(found.sort()).toEqual(Object.keys(BASELINE).sort());
  });

  it("C: referanseimplementasjoner uten fake-prefiks er navngitt og finnes som eksporterte klasser (ingen døde oppføringer)", () => {
    for (const key of Object.keys(UNPREFIXED_REFERENCE_IMPLEMENTATIONS)) {
      const [path, name] = key.split("#") as [string, string];
      const src = readFileSync(join(ROOT, path), "utf8");
      expect(new RegExp(`^export\\s+(?:abstract\\s+)?class\\s+${name}\\b`, "m").test(src), key).toBe(true);
      expect(Object.keys(BASELINE), key).not.toContain(key);
    }
  });
});
