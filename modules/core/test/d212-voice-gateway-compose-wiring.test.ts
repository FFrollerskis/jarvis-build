import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * D-212 (task #120): `apps/voice-gateway` hadde ingen egen docker-compose-
 * tjeneste - fraværende fra det containeriserte lokale oppsettet ved siden av
 * postgres/langfuse/infisical/migrate/api/worker. Denne suiten beviser at
 * `voice-gateway`-tjenesten faktisk finnes, og peker på `api`-tjenestens
 * CONTAINER-INTERNE adresse for `JARVIS_CORE_URL` - IKKE gatewayens egen
 * localhost-default (som ville vært feil inne i compose-nettverket).
 *
 * D-253: `voice-gateway` fikk sitt EGET image (`voice-gateway.Dockerfile`),
 * IKKE lenger det delte `api.Dockerfile`-imaget api/worker/migrate bruker -
 * lokal whisper.cpp/piper trenger et glibc-baseimage + en C/C++-toolchain.
 * `command:`-overstyringen er derfor også borte - det nye imagets egen CMD
 * starter `apps/voice-gateway/src/main.ts` direkte.
 */
function readCompose(): string {
  return readFileSync(fileURLToPath(new URL("../../../infra/local/docker-compose.yml", import.meta.url)), "utf8");
}

function extractServiceBlock(compose: string, serviceName: string): string {
  const lines = compose.split("\n");
  const startIdx = lines.findIndex((l) => new RegExp(`^\\s{2}${serviceName}:\\s*$`).test(l));
  expect(startIdx).toBeGreaterThan(-1);
  const endIdx = lines.findIndex((l, i) => i > startIdx && /^ {2}\S/.test(l));
  return lines.slice(startIdx, endIdx === -1 ? undefined : endIdx).join("\n");
}

describe("D-212: voice-gateway-tjenesten finnes i infra/local/docker-compose.yml", () => {
  const compose = readCompose();
  const block = extractServiceBlock(compose, "voice-gateway");

  it("D-253: bruker sitt EGET image (voice-gateway.Dockerfile), ikke lenger det delte api.Dockerfile", () => {
    expect(block).toMatch(/dockerfile:\s*infra\/local\/voice-gateway\.Dockerfile/);
    expect(block).not.toMatch(/dockerfile:\s*infra\/local\/api\.Dockerfile/);
  });

  it("D-253: ingen command:-overstyring - voice-gateway.Dockerfile sin egen CMD starter apps/voice-gateway/src/main.ts", () => {
    expect(block).not.toMatch(/command:/);
  });

  it("JARVIS_CORE_URL peker på api-tjenestens CONTAINER-INTERNE adresse, ikke localhost-defaulten fra main.ts", () => {
    expect(block).toMatch(/JARVIS_CORE_URL:\s*"http:\/\/api:\$\{JARVIS_API_PORT:-3010\}"/);
  });

  it("avhenger av at api-tjenesten er HELSEFRISK (service_healthy), ikke bare startet", () => {
    expect(block).toMatch(/depends_on:\s*\n\s*api:\s*\n\s*condition:\s*service_healthy/);
  });

  it("porter mappes via JARVIS_VOICE_PORT (default 3020), samme variabel som apps/voice-gateway/src/main.ts leser", () => {
    expect(block).toMatch(/\$\{JARVIS_VOICE_PORT:-3020\}:\$\{JARVIS_VOICE_PORT:-3020\}/);
  });

  it("D-362 (live NAS-funn: host-portpublisering kolliderte med Tailscale Serve, som allerede lyttet på nøyaktig samme port): bundet til KUN loopback (127.0.0.1), ikke alle grensesnitt", () => {
    expect(block).toMatch(/"127\.0\.0\.1:\$\{JARVIS_VOICE_PORT:-3020\}:\$\{JARVIS_VOICE_PORT:-3020\}"/);
  });

  it("har helsesjekk mot /health, samme mønster som api-tjenesten", () => {
    expect(block).toMatch(/wget -qO- http:\/\/127\.0\.0\.1:\$\{JARVIS_VOICE_PORT:-3020\}\/health/);
  });

  const withoutComments = block
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");

  it("Remediering del 1 (JARVIS-080): rå-lyd-dump er FJERNET fra compose - JARVIS_VOICE_DEBUG_DUMP_DIR videresendes ikke (en gammel .env-verdi når aldri containeren)", () => {
    expect(withoutComments).not.toMatch(/JARVIS_VOICE_DEBUG_DUMP_DIR/);
    expect(withoutComments).not.toMatch(/JARVIS_VOICE_DEBUG_DUMP_CONSENT/);
  });

  it("Remediering del 1 (JARVIS-080): ingen volum til /voice-debug monteres - rå lyd har ingen skrivbar sti som standard", () => {
    expect(withoutComments).not.toMatch(/voice-debug/);
    expect(withoutComments).not.toMatch(/^\s{4}volumes:/m);
  });

  it("WP-MC5a (K6, D-MC-33): voice-gateway får ALDRI plattformnøkler (INFISICAL_PLATFORM_*, JARVIS_PLATFORM_*) - hverken bryteren eller plattformens databaserolle/hvelvidentitet", () => {
    expect(withoutComments).not.toMatch(/INFISICAL_PLATFORM_|JARVIS_PLATFORM_/);
  });
});
