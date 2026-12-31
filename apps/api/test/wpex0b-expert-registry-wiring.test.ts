import { generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalizeManifest, publicKeyFingerprint } from "@jarvis/self-modification";
import { constitutionGate, modelCatalogPort, publicationParameters } from "../src/expert-registry-wiring.ts";

/**
 * WP-EX0b del b: de ekte portene uten database. Konstitusjonsporten verifiserer FERSKT i hvert kall (aldri en cachet status) med samme filer og pinning som oppstartssjekken, og modellkatalogen lukker dossierets modellfelt. Testen bygger sin egen signerte
 * og usignerte katalog fra en kopi av det innsjekkede manifestet og rører aldri `config/evolution/`.
 */
const REPO_CONFIG = fileURLToPath(new URL("../../../config/evolution/", import.meta.url));
let work: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "wpex0b-wiring-"));
});
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function signedDir(version = 2): { dir: string; pin: string; manifestPath: string } {
  const dir = mkdtempSync(join(work, "signed-"));
  const manifest = JSON.stringify({ ...(JSON.parse(readFileSync(join(REPO_CONFIG, "constitution.v1.json"), "utf8")) as Record<string, unknown>), version });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(join(dir, "constitution.v1.json"), manifest);
  writeFileSync(join(dir, "constitution.pub.pem"), publicKey.export({ type: "spki", format: "pem" }).toString());
  writeFileSync(join(dir, "constitution.v1.sig"), sign(null, Buffer.from(canonicalizeManifest(JSON.parse(manifest)), "utf8"), privateKey).toString("base64"));
  return { dir, pin: publicKeyFingerprint(publicKey), manifestPath: join(dir, "constitution.v1.json") };
}

async function check(env: Record<string, string | undefined>, configDir: string): Promise<{ result: Awaited<ReturnType<ReturnType<typeof constitutionGate>["verify"]>>; codes: unknown[] }> {
  const codes: unknown[] = [];
  const result = await constitutionGate(env, { configDir, log: (line) => codes.push(line["code"]) }).verify();
  return { result, codes };
}

describe("constitutionGate", () => {
  it("usignert, uten festet nøkkel, feil nøkkel og ugyldig/for høy terskel er alle `constitution_not_verified`; årsaken går kun til loggen", async () => {
    const unsigned = mkdtempSync(join(work, "unsigned-"));
    copyFileSync(join(REPO_CONFIG, "constitution.v1.json"), join(unsigned, "constitution.v1.json"));
    const signed = signedDir();
    const other = signedDir();
    const cases: Array<[Record<string, string | undefined>, string, string]> = [
      [{}, unsigned, "constitution_unsigned"],
      [{ JARVIS_CONSTITUTION_PUBKEY_SHA256: signed.pin }, unsigned, "constitution_unsigned"],
      [{}, signed.dir, "constitution_key_not_pinned"],
      [{ JARVIS_CONSTITUTION_PUBKEY_SHA256: "   " }, signed.dir, "constitution_key_not_pinned"],
      [{ JARVIS_CONSTITUTION_PUBKEY_SHA256: other.pin }, signed.dir, "constitution_key_mismatch"],
      [{ JARVIS_CONSTITUTION_PUBKEY_SHA256: signed.pin, JARVIS_CONSTITUTION_MIN_VERSION: "abc" }, signed.dir, "constitution_min_version_invalid"],
      [{ JARVIS_CONSTITUTION_PUBKEY_SHA256: signed.pin, JARVIS_CONSTITUTION_MIN_VERSION: "3" }, signed.dir, "constitution_rollback"]
    ];
    for (const [env, dir, code] of cases) {
      const { result, codes } = await check(env, dir);
      expect(result, code).toEqual({ ok: false, code: "constitution_not_verified" });
      expect(codes, code).toEqual([code]);
    }
  });

  it("signert + festet nøkkel + oppfylt terskel gir versjonen og avtrykket", async () => {
    const signed = signedDir(4);
    for (const min of [undefined, "", "4", "1"]) {
      const { result, codes } = await check({ JARVIS_CONSTITUTION_PUBKEY_SHA256: signed.pin, JARVIS_CONSTITUTION_MIN_VERSION: min }, signed.dir);
      expect(result, String(min)).toMatchObject({ ok: true, version: 4 });
      if (result.ok) expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(codes).toEqual([]);
    }
  });

  it("verifiseres på nytt i HVERT kall (aldri en cachet oppstartsstatus): en endring i manifestet etter første kall oppdages", async () => {
    const signed = signedDir();
    const port = constitutionGate({ JARVIS_CONSTITUTION_PUBKEY_SHA256: signed.pin }, { configDir: signed.dir });
    expect((await port.verify()).ok).toBe(true);
    const manifest = JSON.parse(readFileSync(signed.manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(signed.manifestPath, JSON.stringify({ ...manifest, issued_by: "someone-else" }));
    expect(await port.verify()).toEqual({ ok: false, code: "constitution_not_verified" });
  });
});

describe("modelCatalogPort", () => {
  it("leverandør OG modell må stemme med katalogen; uten `JARVIS_MODEL_CATALOG` brukes kodestandarden", () => {
    const port = modelCatalogPort({});
    expect(port.isRegistered("openai", "gpt-5")).toBe(true);
    expect(port.isRegistered("anthropic", "gpt-5")).toBe(false);
    expect(port.isRegistered("openai", "gpt-5 ")).toBe(false);
    expect(port.isRegistered("example", "m")).toBe(false);
  });

  it("en oppgitt katalog erstatter standarden, og en ugyldig katalog kaster (aldri en stille standard)", () => {
    const custom = modelCatalogPort({ JARVIS_MODEL_CATALOG: JSON.stringify([{ provider: "example", model: "m", tier: "fast", cost_class: 1 }]) });
    expect(custom.isRegistered("example", "m")).toBe(true);
    expect(custom.isRegistered("openai", "gpt-5")).toBe(false);
    for (const raw of ["ikke json", "{}", '[{"provider":"example"}]']) {
      expect(() => modelCatalogPort({ JARVIS_MODEL_CATALOG: raw }).isRegistered("example", "m"), raw).toThrow();
    }
  });
});

describe("publicationParameters", () => {
  it("er nøyaktig tenant, ekspert, versjon, målscope, dossier-avtrykk og konstitusjonens versjon og avtrykk (ingenting annet bindes, ingenting utelates)", () => {
    const publication = { tenant_id: "tenant-a", expert_id: "e", version_id: `exv1_${"a".repeat(64)}`, target_scope: "private", dossier_digest: "b".repeat(64), constitution_version: 2, constitution_digest: "c".repeat(64) };
    expect(publicationParameters({ ...publication, extra: "x" } as never)).toEqual(publication);
  });
});
