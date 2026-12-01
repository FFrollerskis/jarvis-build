import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeIdp, type FakeIdp } from "./support/fake-idp.ts";
import { conformanceChecks, registerIdpConformance } from "./support/idp-conformance.ts";

/**
 * WP-MC1a K9: conformance-suiten kjøres (1) ALLTID mot fake-IdP-en (både RS256 og ES256, utsteder med og uten sti) og (2) parametrisert mot en EKTE utsteder KUN når eieren selv setter
 * `JARVIS_OIDC_CONFORMANCE_ISSUER` (+ `_CLIENT_ID` og `_REDIRECT_URI`). Uten variablene er den ekte suiten `skip` (IKKE kjørt - `NOT VERIFIED`), og ingen test i CI gjør nettverkskall utover loopback.
 */
let rsa: FakeIdp;
let es: FakeIdp;
let pathful: FakeIdp;
beforeAll(async () => {
  rsa = await startFakeIdp();
  es = await startFakeIdp({ alg: "ES256" });
  pathful = await startFakeIdp({ issuerPath: "/tenant/realm" });
});
afterAll(async () => {
  await Promise.all([rsa.stop(), es.stop(), pathful.stop()]);
});

registerIdpConformance("fake IdP, RS256", () => ({ issuer: rsa.issuer, clientId: rsa.clientId, redirectUri: rsa.redirectUris[0]!, allowInsecureLoopback: true }));
registerIdpConformance("fake IdP, ES256", () => ({ issuer: es.issuer, clientId: es.clientId, redirectUri: es.redirectUris[0]!, allowInsecureLoopback: true }));
registerIdpConformance("fake IdP, utsteder med sti", () => ({ issuer: pathful.issuer, clientId: pathful.clientId, redirectUri: pathful.redirectUris[0]!, allowInsecureLoopback: true }));

const REAL_ISSUER = process.env["JARVIS_OIDC_CONFORMANCE_ISSUER"];
registerIdpConformance(
  "EKTE utsteder (kjøres kun når JARVIS_OIDC_CONFORMANCE_ISSUER er satt; eierverifisering)",
  () => ({
    issuer: REAL_ISSUER as string,
    clientId: process.env["JARVIS_OIDC_CONFORMANCE_CLIENT_ID"] ?? "unset-client-id",
    redirectUri: process.env["JARVIS_OIDC_CONFORMANCE_REDIRECT_URI"] ?? "https://unset.invalid/auth/oidc/callback",
    allowInsecureLoopback: false
  }),
  { skip: REAL_ISSUER === undefined || REAL_ISSUER === "" }
);

describe("conformance-suiten er ikke vakuøs: en IdP som bryter reglene FEILER den", () => {
  const target = (idp: FakeIdp) => ({ issuer: idp.issuer, clientId: idp.clientId, redirectUri: idp.redirectUris[0]!, allowInsecureLoopback: true });
  const check = (prefix: string) => conformanceChecks.find((c) => c.name.startsWith(prefix))!;

  it("uten S256 i discovery feiler PKCE-kontrollen og kontrollen av autorisasjonsadressen", async () => {
    const plainOnly = await startFakeIdp({ pkceMethods: ["plain"] });
    try {
      await expect(check("discovery: PKCE").run(target(plainOnly))).rejects.toThrow();
      await expect(check("klienten bygger").run(target(plainOnly))).rejects.toThrow();
      await expect(check("discovery: 200").run(target(plainOnly))).resolves.toBeUndefined();
    } finally {
      await plainOnly.stop();
    }
  });

  it("feil issuer i dokumentet, http-endepunkter mot en ekte (ikke-loopback) utsteder og privat nøkkel i JWKS feiler de respektive kontrollene", async () => {
    const wrong = await startFakeIdp();
    try {
      wrong.override.discovery = (doc) => ({ json: { ...doc, issuer: "https://other.example.test" } });
      await expect(check("discovery: 200").run(target(wrong))).rejects.toThrow();
      wrong.override.discovery = undefined as never;
      await expect(check("discovery: 200").run({ ...target(wrong), allowInsecureLoopback: false })).rejects.toThrow();
      wrong.override.jwks = (jwks) => ({ json: { keys: [{ ...(jwks.keys[0] as object), d: "AAAA" }] } });
      await expect(check("JWKS").run(target(wrong))).rejects.toThrow();
      wrong.override.jwks = () => ({ json: { keys: [{ kty: "oct", kid: "s", k: "AAAA" }] } });
      await expect(check("JWKS").run(target(wrong))).rejects.toThrow();
    } finally {
      await wrong.stop();
    }
  });

  it("registrerte kontroller dekker discovery, PKCE/alg, JWKS og autorisasjonsadresse (fire)", () => {
    expect(conformanceChecks).toHaveLength(4);
    expect(new Set(conformanceChecks.map((c) => c.name)).size).toBe(4);
  });
});
