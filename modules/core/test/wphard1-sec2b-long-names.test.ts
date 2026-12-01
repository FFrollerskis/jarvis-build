import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redactForLog, redactLogText, scanForSecrets } from "../src/services/secret-scan.ts";
import { doubling, isSuperLinear, repeatedTo } from "./support/scaling.ts";
import { body } from "./support/secret-fixtures.ts";

/**
 * WP-HARD1 (SEC2b, N12): `secret_blob` hopper bevisst over et nøkkelord bak >= 24 tegn av løperklassen (N1-vernet mot kvadratisk tid), og tapte dermed lange konfig-navn der verdien er en hex-/base64-blob
 * (`database_encryption_master_key: <hex>`, `…_signing_key = <base64>`, `…_hmac`, `…_salt`, `…_seed`, `…_pepper`: 27 av 39 former i delta-3-reviewen). Langnavn-regelen (samme regeltype `secret_blob`) er komplementet:
 * navnet må starte der en løper starter (ÉN start pr løper), er 24-127 tegn før nøkkelordet, og nøkkelordet står SIST i navnet rett før verdien.
 *
 * Testen bevarer tre ting: (1) alle 39 reviewer-former er fanget (verdien redigert, navnet stående), (2) presisjonen (hasher under cache-/sjekksum-nøkler, UUID, ikke-tilfeldige og korte verdier, navn uten nøkkelord, ord i prosa)
 * og den ene gjenværende, pinnede grensen (>= 128 tegn foran nøkkelordet), og (3) skalering (CPU-tidsforhold t(2N)/t(N) < 2,5) for de adversarielle formene regelen kan ha åpnet. Ingen ferdige nøkkelformer står i kilden:
 * heksverdien utledes ved kjøring.
 */
const HEX64 = createHash("sha256").update("wphard1-sec2b").digest("hex");
const HEX40 = createHash("sha1").update("wphard1-sec2b").digest("hex");
const B64 = body(44, 7);
const MARK = /\[REDACTED:[a-z_]+\]/;

const LOST_ON_MAIN = [
  "database_encryption_master_key", "cloudflare_zone_signing_key", "django_session_cookie_signing_key", "webhook_payload_verification_hmac", "application_server_side_salt",
  "totp_provisioning_shared_seed", "customer_data_encryption_pepper", "very_long_name_for_the_api_token", "password_reset_token_signing_secret", "DATABASE_ENCRYPTION_MASTER_KEY", "aaaaaaaaaaaaaaaaaaaaaaaakey"
];
const SHORT = ["encryption_key", "master_key"];

describe("(1) alle 39 former fra delta-3-reviewen (13 navn x `: hex`, ` = base64`, ` hex`)", () => {
  for (const name of [...LOST_ON_MAIN, ...SHORT]) {
    for (const [sep, value] of [[": ", HEX64], [" = ", B64], [" ", HEX64]] as const) {
      it(`${name}${sep.replace(/ /g, "␠")}<verdi>: verdien redigeres, navnet står`, () => {
        const text = `${name}${sep}${value}`;
        const out = scanForSecrets(text);
        expect(out.text, text).not.toContain(value);
        expect(out.text.startsWith(name)).toBe(true);
        expect(out.text).toMatch(MARK);
        expect(out.findings.length).toBeGreaterThan(0);
        // idempotent: en allerede redigert tekst endres ikke
        expect(scanForSecrets(out.text).text).toBe(out.text);
      });
    }
  }

  it("samme former i en YAML-/ini-/shell-ramme (innrykk, `export`, flere linjer) og gjennom loggredaksjonen (`redactLogText`/`redactForLog`)", () => {
    const yaml = ["crypto:", `  ${LOST_ON_MAIN[0]}: ${HEX64}`, `  ${LOST_ON_MAIN[1]} = ${B64}`, "  retries: 3"].join("\n");
    const out = scanForSecrets(yaml).text;
    expect(out).not.toContain(HEX64);
    expect(out).not.toContain(B64);
    expect(out).toContain("retries: 3");
    expect(scanForSecrets(`export ${LOST_ON_MAIN[4]}=${HEX64}`).text).not.toContain(HEX64);
    expect(redactLogText(`config ${LOST_ON_MAIN[5]}: ${HEX64} lastet`)).not.toContain(HEX64);
    expect(String(redactForLog(`config ${LOST_ON_MAIN[6]}: ${B64} lastet`))).not.toContain(B64);
  });

  it("nøkkelordet `credential` og punktum-/bindestrek-adskilte navn (`app.crypto.provider.database.encryption.master_key`, `crypto-provider-database-encryption-master-key`) fanges også", () => {
    for (const name of ["payment_service_provider_account_credential", "app.crypto.provider.database.encryption.master_key", "app.crypto.provider_database_encryption_master_key", "crypto-provider-database-encryption-master-key", "APP.CRYPTO.PROVIDER.DATABASE.ENCRYPTION.PEPPER"]) {
      for (const sep of [": ", "=", " = ", " "]) {
        const text = `${name}${sep}${HEX64}`;
        expect(scanForSecrets(text).text, text).not.toContain(HEX64);
        expect(scanForSecrets(text).text.startsWith(name)).toBe(true);
      }
    }
  });

  it("norske nøkkelord og flertall/bestemt form i det lange navnet fanges også", () => {
    for (const name of ["databasekryptering_hovedsignerings_nøkkel", "customer_data_encryption_secrets", "payment_service_provider_hemmelighet", "application_session_signing_keys"]) {
      const text = `${name}: ${HEX64}`;
      expect(scanForSecrets(text).text, text).not.toContain(HEX64);
    }
  });
});

describe("(2) presisjon og den pinnede grensen", () => {
  it("en 40-/64-sifret heksverdi under et navn som ender på commit/cache/etag/checksum/digest + key er en sjekksum, ikke en hemmelighet (som det korte navnet)", () => {
    for (const name of ["docker_build_layer_cache_key", "release_artifact_checksum_key", "continuous_integration_commit_key", "registry_image_manifest_digest_key", "http_response_validator_etag_key"]) {
      for (const value of [HEX40, HEX64]) {
        const text = `${name}: ${value}`;
        expect(scanForSecrets(text).text, text).toBe(text);
      }
    }
    // men en tilfeldig base64-verdi (ikke en sjekksum) under samme navn redigeres, og en hex under et ANNET langt nøkkelnavn også
    expect(scanForSecrets(`docker_build_layer_cache_key: ${B64}`).text).not.toContain(B64);
    expect(scanForSecrets(`customer_data_encryption_pepper: ${HEX64}`).text).not.toContain(HEX64);
  });

  it("UUID, ikke-tilfeldig (bare små bokstaver), for kort verdi, og et langt navn uten nøkkelord er IKKE hemmeligheter", () => {
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    for (const text of [
      `customer_account_lookup_reference_key: ${uuid}`,
      "customer_account_lookup_reference_key: abcdefghijklmnopqrstuvwxyzabcdefghij",
      `customer_account_lookup_reference_key: ${B64.slice(0, 31)}`,
      `database_encryption_master_configuration_value: ${HEX64}`,
      `database_encryption_master_configuration_value ${B64}`
    ]) expect(scanForSecrets(text).text, text).toBe(text);
  });

  it("en UUID med blandet store/små bokstaver, og hex-verdier uten sifre eller uten A-F-bokstaver (ikke tilfeldige nøkler), er IKKE hemmeligheter", () => {
    const name = "customer_account_lookup_reference_key";
    for (const value of ["123E4567-e89b-42D3-a456-426614174000", "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8", "xX1".repeat(12), "1".repeat(32), "12345678901234567890123456789012", "abcdefabcdefabcdefabcdefabcdefab", "ABCDEFABCDEFABCDEFABCDEFABCDEFAB"]) {
      const text = `${name}: ${value}`;
      expect(scanForSecrets(text).text, text).toBe(text);
    }
  });

  it("ord i prosa: lange identifikatorer med nøkkelord midt i, uten verdi rett etter nøkkelordet, redigeres ikke", () => {
    for (const text of [
      `the documentation_for_the_monitoring_dashboard_primary_key is described below ${HEX64}`,
      `see database_encryption_master_key_rotation_policy: ${HEX64}`,
      `the very_long_identifier_name_for_the_service_key column holds ids, hash ${HEX64}`
    ]) expect(scanForSecrets(text).text, text).toBe(text);
  });

  it("DEN GJENVÆRENDE GRENSEN (pinnet): nøkkelordet bak 128 eller flere tegn av løperklassen fanges ikke av tekstmønsteret (127 gjør); et nøkkelord bak 24-127 tegn fanges", () => {
    for (const n of [24, 25, 60, 126, 127]) expect(scanForSecrets(`x ${"a".repeat(n)}key: ${HEX64} y`).text, `${n} tegn foran`).not.toContain(HEX64);
    for (const n of [128, 129, 200]) expect(scanForSecrets(`x ${"a".repeat(n)}key: ${HEX64} y`).text, `${n} tegn foran (kjent grense)`).toContain(HEX64);
  });

  it("verdiens nedre grense er 32 tegn (hex og base64): 32 redigeres, 31 ikke; og en verdi LIMT på nøkkelordet (`…_key<verdi>`) er ett ord, ikke en nøkkel + verdi", () => {
    const name = LOST_ON_MAIN[0];
    expect(scanForSecrets(`${name}: ${HEX64.slice(0, 32)}`).text).not.toContain(HEX64.slice(0, 32));
    expect(scanForSecrets(`${name}: ${HEX64.slice(0, 31)}`).text).toBe(`${name}: ${HEX64.slice(0, 31)}`);
    expect(scanForSecrets(`${name}: ${B64.slice(0, 32)}`).text).not.toContain(B64.slice(0, 32));
    expect(scanForSecrets(`${name}: ${B64.slice(0, 31)}`).text).toBe(`${name}: ${B64.slice(0, 31)}`);
    const glued = `${name}${HEX64}`;
    expect(scanForSecrets(glued).text).toBe(glued);
  });

  it("korte navn er uendret (`secret_blob` tar dem fortsatt; langnavn-regelen dupliserer ikke): nøyaktig ÉN redigering pr verdi", () => {
    for (const name of SHORT) {
      const out = scanForSecrets(`${name}: ${HEX64}`);
      expect(out.findings).toEqual([{ kind: "secret_blob", count: 1 }]);
      expect(out.text.match(/\[REDACTED/g)).toHaveLength(1);
    }
    const long = scanForSecrets(`${LOST_ON_MAIN[0]}: ${HEX64}`);
    expect(long.findings).toEqual([{ kind: "secret_blob", count: 1 }]);
  });
});

describe("(3) skalering: ingen av formene langnavn-regelen kan ha åpnet er superlineære (CPU-tid, t(2N)/t(N) < 2,5)", () => {
  const A24 = "a".repeat(24);
  const A30 = "a".repeat(30);
  const A127 = "x".repeat(127);
  const SHAPES: Array<[string, (n: number) => string]> = [
    ["24 tegn + key, gjentatt uten skille (én gigantisk løper med nøkkelord overalt)", (n) => repeatedTo(`${A24}key`, n, "===")],
    ["24 tegn + key + `=`, gjentatt", (n) => repeatedTo(`${A24}key=`, n, "===")],
    ["30 tegn + `_key=` + 40 tegn verdi + blank, gjentatt (hvert navn leser en verdi)", (n) => repeatedTo(`${A30}_key=${body(40, 3)} `, n)],
    ["30 tegn + `_key=` + verdi som aldri avsluttes (avsluttende `===`)", (n) => repeatedTo(`${A30}_key=${body(40, 4)}`, n, "===")],
    ["127 tegn + token + blank, gjentatt", (n) => repeatedTo(`${A127}token `, n)],
    ["127 tegn + `token=`, gjentatt uten blank", (n) => repeatedTo(`${A127}token=`, n, "===")],
    ["N1-formen `key-`xN + `===` (secret_blob-lookbehind-vernet må holde)", (n) => repeatedTo("key-", n, "===")],
    ["N1-formen `key/`xN + `===`", (n) => repeatedTo("key/", n, "===")],
    ["én lang løper uten nøkkelord (snake_case, 1 MiB-form)", (n) => repeatedTo("segment_", n)],
    ["lange navn uten nøkkelord, adskilt av blank (mange løperstarter, hver med full baktracking)", (n) => repeatedTo(`${A127} `, n)],
    ["nøkkelord i hver løper rett etter 24 tegn, adskilt av blank", (n) => repeatedTo(`${A24}key `, n)],
    ["hex-løper som kan lese seg til en nøkkelord-lignende hale", (n) => repeatedTo(`${HEX64}_key`, n, "===")],
    ["langnavn + `: ` + blob, gjentatt (treff i hvert ledd)", (n) => repeatedTo(`${LOST_ON_MAIN[0]}: ${HEX64}\n`, n)]
  ];
  for (const [label, make] of SHAPES) {
    it(label, () => {
      const d = doubling(scanForSecrets, make, 16_000, 5);
      expect(isSuperLinear(d), `${label}: ${d.small.toFixed(1)} -> ${d.large.toFixed(1)} ms CPU (forhold ${d.ratio.toFixed(1)})`).toBe(false);
    }, 60_000);
  }

  it("konstanten: de verste formene koster høyst ca. 3 s pr MiB (CPU) - en grov avgrensning, ikke en veggklokkegrense", () => {
    const worst = Math.max(...SHAPES.map(([, make]) => doubling(scanForSecrets, make, 256 * 1024, 1).small));
    // 256 KiB: lineær kostnad ved 3 s/MiB = 0,75 s; en sterk overskridelse (kvadratisk) ville gitt titalls sekunder
    expect(worst).toBeLessThan(4000);
  }, 180_000);
});
