import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { redactForLog, redactLogText, scanForSecrets } from "../src/services/secret-scan.ts";
import { doubling, repeatedTo, scalingFinding } from "./support/scaling.ts";
import { body } from "./support/secret-fixtures.ts";

/**
 * WP-HARD1 (SEC2b, N12): `secret_blob` hopper bevisst over et nøkkelord bak >= 24 tegn av løperklassen (N1-vernet mot kvadratisk tid), og tapte dermed lange konfig-navn der verdien er en hex-/base64-blob
 * (`database_encryption_master_key: <hex>`, `…_signing_key = <base64>`, `…_hmac`, `…_salt`, `…_seed`, `…_pepper`: 27 av 39 former i delta-3-reviewen). Langnavn-regelen (samme regeltype `secret_blob`) er komplementet:
 * navnet må starte der en løper starter (ÉN start pr løper), er 24-127 tegn før nøkkelordet, og nøkkelordet står SIST i navnet rett før verdien.
 *
 * Testen bevarer tre ting: (1) alle 39 reviewer-former er fanget (verdien redigert, navnet stående), (2) presisjonen (hasher under cache-/sjekksum-nøkler, UUID, ikke-tilfeldige og korte verdier, navn uten nøkkelord, ord i prosa)
 * og den ene gjenværende, pinnede grensen (>= 128 tegn foran nøkkelordet), og (3) skalering (CPU-tidsforhold t(2N)/t(N) < 2,5) for de adversarielle formene regelen kan ha åpnet. Ingen ferdige nøkkelformer står i kilden:
 * heksverdien utledes ved kjøring.
 *
 * Mutasjonsbevis (lead, 54 mutanter mot langnavn-regelen og skip-hjelperen, hver kjørt for seg): 52 drept av denne filen; de to som overlever er EKVIVALENTE (hex-alternativet `[0-9A-Fa-f]{32,}` er en delmengde av base64-alternativet, og `startsWithMarker` er død kode i regelen fordi verdiklassen ikke har `[`).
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
const NAME_A = LOST_ON_MAIN[0] as string; // database_encryption_master_key
const NAME_B = LOST_ON_MAIN[1] as string; // cloudflare_zone_signing_key
const NAME_C = LOST_ON_MAIN[2] as string; // django_session_cookie_signing_key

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

  // ---- (review B, M2) deteksjonen er låst mot hver delregel: en mutant som fjerner én av dem må felle minst én av testene under ----
  it("(review B, M2) verdien i anførselstegn (`\"…\"`, `'…'`, ``` `…` ```): verdien redigeres, navnet og det avsluttende anførselstegnet står", () => {
    const name = NAME_A;
    for (const q of ['"', "'", "`"]) {
      for (const value of [HEX64, B64]) {
        const text = `${name}: ${q}${value}${q}`;
        const out = scanForSecrets(text).text;
        expect(out, text).not.toContain(value);
        expect(out.startsWith(`${name}: ${q}`), text).toBe(true);
        expect(out.endsWith(q), text).toBe(true);
        expect(out).toMatch(MARK);
      }
    }
  });

  it("(review B, M2) base64 med utfylling (`=` og `==`) redigeres helt - ingen utfylling blir stående igjen", () => {
    const name = NAME_B;
    for (const value of [`${B64}=`, `${B64.slice(0, 43)}==`]) {
      const out = scanForSecrets(`${name} = ${value}`).text;
      expect(out).not.toContain(value.slice(0, 40));
      expect(out, value).toMatch(/\[REDACTED:[a-z_]+\]$/);
    }
  });

  it("(review B, M2) STOR- og blandet-case hex (heksverdien er ikke bare små bokstaver)", () => {
    const upper = HEX64.toUpperCase();
    const mixed = HEX64.replace(/[a-f]/g, (c, i) => (i % 2 === 0 ? c.toUpperCase() : c));
    expect(/[0-9]/.test(upper) && /[A-F]/.test(upper) && /[0-9]/.test(mixed) && /[A-F]/.test(mixed) && /[a-f]/.test(mixed)).toBe(true);
    for (const value of [upper, mixed]) {
      for (const name of [NAME_A, NAME_C]) {
        const out = scanForSecrets(`${name}: ${value}`).text;
        expect(out, `${name}: ${value}`).not.toContain(value);
        expect(out.startsWith(name)).toBe(true);
      }
    }
  });

  it("(review B, M2) navn med sifre (`sha256_…_key`, `v2_…_hmac`, `oauth2_…_seed`) fanges", () => {
    for (const name of ["sha256_webhook_delivery_signing_key", "v2_application_session_cookie_hmac", "oauth2_client_credential_rotation_seed", "aes256_gcm_envelope_master_key"]) {
      for (const sep of [": ", " = ", "="]) {
        const text = `${name}${sep}${HEX64}`;
        const out = scanForSecrets(text).text;
        expect(out, text).not.toContain(HEX64);
        expect(out.startsWith(name)).toBe(true);
      }
    }
  });

  it("(review B, M2) alle forbindelsene mellom navn og verdi: `:`, `=`, `=>`, `is`, `er`, blank (og med flere blanke)", () => {
    const name = NAME_A;
    for (const sep of [": ", ":", "=", " = ", "=>", " => ", " is ", " er ", " ", "   ", ":\t"]) {
      for (const value of [HEX64, B64]) {
        const text = `${name}${sep}${value}`;
        const out = scanForSecrets(text).text;
        expect(out, JSON.stringify(text)).not.toContain(value);
        expect(out.startsWith(name), JSON.stringify(text)).toBe(true);
      }
    }
  });

  it("(review B, M2) hvert nøkkelord i langnavn-regelen fanges: secret, key, token, password, passwd, passord, credential, hmac, salt, pepper, signature, seed, nøkkel, nøkler, nøklene, hemmelighet", () => {
    const names = [
      "payment_service_provider_account_secret", "payment_service_provider_account_key", "payment_service_provider_account_token", "customer_portal_database_password",
      "legacy_ldap_bind_service_passwd", "kundeportal_database_innlogging_passord", "payment_service_provider_account_credential", "webhook_payload_verification_hmac",
      "application_server_side_salt", "customer_data_encryption_pepper", "payment_gateway_webhook_signature", "totp_provisioning_shared_seed",
      "databasekryptering_hovedsignerings_nøkkel", "kundeportal_database_krypterings_nøkler", "kundeportal_database_krypterings_nøklene", "payment_service_provider_hemmelighet"
    ];
    expect(names).toHaveLength(16);
    // tre skilletegn: `NAVN: verdi` fanges for flere av navnene også av `NAVN=verdi`-/nøkkelnavn-reglene (`named_secret`), så den blanke formen (`NAVN verdi`) er den som låser langnavn-regelens EGET nøkkelord
    for (const name of names) {
      for (const sep of [": ", " = ", " "]) {
        for (const value of [HEX64, B64]) {
          const text = `${name}${sep}${value}`;
          const out = scanForSecrets(text).text;
          expect(out, text).not.toContain(value);
          expect(out.startsWith(name), text).toBe(true);
        }
      }
    }
  });

  it("(review B, M2) alle suffiksene (`s`, `en`, `et`, `er`, `ene`): `…_keys`, `…_tokenen`, `…_secretet`, `…_hmacer`, `…_hemmelighetene`, `…_keyene`", () => {
    for (const name of ["customer_data_encryption_keys", "application_session_signing_tokenen", "payment_service_provider_secretet", "webhook_payload_verification_hmacer", "payment_service_provider_hemmelighetene", "application_session_signing_keyene"]) {
      for (const sep of [": ", " "]) {
        const text = `${name}${sep}${HEX64}`;
        const out = scanForSecrets(text).text;
        expect(out, text).not.toContain(HEX64);
        expect(out.startsWith(name), text).toBe(true);
      }
    }
  });

  it("(review B, L1) navn med `/` og `+` (vault-/kv-stier): `secret/data/prod/master_key: <hex>` og `kv/…/encryption/master_key = <base64>` fanges", () => {
    for (const name of ["secret/data/prod/master_key", "kv/prod/platform/database/encryption/master_key", "team+prod/payment/signing/master_hmac"]) {
      for (const [sep, value] of [[": ", HEX64], [" = ", B64]] as const) {
        const text = `${name}${sep}${value}`;
        const out = scanForSecrets(text).text;
        expect(out, text).not.toContain(value);
        expect(out.startsWith(name), text).toBe(true);
      }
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

  it("(review B, L2) skip-regelen er forankret på navnets SLUTT og tåler forbindelse/anførselstegn: `…cache_key = \"<digest>\"`/`… is <digest>` hoppes over, men et navn som bare INNEHOLDER `cache-key` redigeres", () => {
    for (const text of [
      `docker_build_layer_cache_key = "${HEX64}"`, `docker_build_layer_cache_key = '${HEX64}'`, `docker_build_layer_cache_key is ${HEX64}`, `docker_build_layer_cache_key => ${HEX40}`, `docker_build_layer_cache_key:${HEX64}`
    ]) expect(scanForSecrets(text).text, text).toBe(text);
    // kun SHA-1-/SHA-256-lengdene (40/64) er sjekksummer/git-SHA: en hex av en annen lengde under samme navn er fortsatt en mulig nøkkel
    for (const length of [32, 48, 63, 65, 96, 128]) {
      const value = (HEX64 + HEX64).slice(0, length);
      const text = `docker_build_layer_cache_key: ${value}`;
      expect(scanForSecrets(text).text, text).not.toContain(value);
    }
    for (const name of ["cache-key-encryption-signing-key", "commit_key_rotation_master_signing_key", "digest-key-service-master-signing-key", "etag_key_derivation_service_master_hmac"]) {
      for (const value of [HEX40, HEX64]) {
        const text = `${name}: ${value}`;
        const out = scanForSecrets(text).text;
        expect(out, text).not.toContain(value);
        expect(out.startsWith(name), text).toBe(true);
      }
    }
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
    // (review B, L3) ingen annen regel dekker disse: verken `NAVN=verdi` eller en JSON-nøkkel av samme lengde fanges (målt). Grensen er en dokumentert, pinnet rest - ikke «dekket av nøkkelnavn-klassifisereren».
    expect(scanForSecrets(`${"a".repeat(130)}_key=${HEX64}`).text).toContain(HEX64);
    expect(scanForSecrets(`{"${"a".repeat(130)}_key": "${HEX64}"}`).text).toContain(HEX64);
  });

  // WP-SECFIX14: `…_master_key` redigeres nå på navnet alene, uansett form. Grensene til blob-regelen prøves derfor med et langt navn som ikke er et nøkkelnavn.
  const BLOB_ONLY_NAME = LOST_ON_MAIN[4] as string; // application_server_side_salt

  it("(review B, L8) verdien må avsluttes: tre `=` (`<b64>===`) og en hex-verdi etterfulgt av flere løpertegn er IKKE en blob (lik `secret_blob`), mens `==` redigeres helt", () => {
    const name = BLOB_ONLY_NAME;
    const three = `${name}: ${B64}===`;
    expect(scanForSecrets(three).text).toBe(three);
    const two = `${name}: ${B64.slice(0, 43)}==`;
    expect(scanForSecrets(two).text).not.toContain(B64.slice(0, 40));
    const tail = `${name}: ${HEX64}g`;
    expect(scanForSecrets(tail).text).toBe(tail);
  });

  it("verdiens nedre grense er 32 tegn (hex og base64): 32 redigeres, 31 ikke; og en verdi LIMT på nøkkelordet (`…_key<verdi>`) er ett ord, ikke en nøkkel + verdi", () => {
    const name = BLOB_ONLY_NAME;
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
    ["N1-formen `key+`xN + `===` (uten `+` i lookbehind-klassen er den kvadratisk: 16 KB tok 4,5 s i delta-reviewen)", (n) => repeatedTo("key+", n, "===")],
    ["N1-formen `seed+`xN og `salt.`xN + `===`", (n) => repeatedTo("seed+salt.", n, "===")],
    ["én lang løper uten nøkkelord (snake_case, 1 MiB-form)", (n) => repeatedTo("segment_", n)],
    ["lange navn uten nøkkelord, adskilt av blank (mange løperstarter, hver med full baktracking)", (n) => repeatedTo(`${A127} `, n)],
    ["nøkkelord i hver løper rett etter 24 tegn, adskilt av blank", (n) => repeatedTo(`${A24}key `, n)],
    ["hex-løper som kan lese seg til en nøkkelord-lignende hale", (n) => repeatedTo(`${HEX64}_key`, n, "===")],
    ["langnavn + `: ` + blob, gjentatt (treff i hvert ledd)", (n) => repeatedTo(`${LOST_ON_MAIN[0]}: ${HEX64}\n`, n)]
  ];
  for (const [label, make] of SHAPES) {
    it(label, () => {
      // `scalingFinding` måler på nytt (7 kjøringer) før et flagget tilfelle regnes som funn: en lastutløst enkeltutslag (GC/JIT på ca. 1 ms) er ikke et stabilt forhold over grensen (delta-review N3); en kvadratisk regel flagges i begge målinger.
      const finding = scalingFinding(label, scanForSecrets, make, 32_000, 3);
      expect(finding, finding ?? "").toBeNull();
    }, 120_000);
  }

  it("konstanten: de verste formene koster høyst ca. 3 s pr MiB (CPU) - en grov avgrensning, ikke en veggklokkegrense", () => {
    const worst = Math.max(...SHAPES.map(([, make]) => doubling(scanForSecrets, make, 256 * 1024, 1).small));
    // 256 KiB: lineær kostnad ved 3 s/MiB = 0,75 s; en sterk overskridelse (kvadratisk) ville gitt titalls sekunder
    expect(worst).toBeLessThan(4000);
  }, 180_000);
});

describe("(4) kildepinn: lookbehind-ene som holder N1/N12 lineære (delta-review N2)", () => {
  const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "services", "secret-scan.ts"), "utf8");
  const ruleLines = SRC.split("\n").filter((l) => l.trimStart().startsWith("{ kind: \"secret_blob\", re: /"));

  it("den korte regelen har lookbehind `(?<![A-Za-z0-9+/_-]{24})` og langnavn-regelen `(?<![A-Za-z0-9+/_.-])` som første ledd (fjernes `+` eller `/` blir `key+`xN og `key/`xN kvadratiske; tidsmåling alene låser det ikke deterministisk, og to av formene ligger bare i fuzzen)", () => {
    expect(ruleLines).toHaveLength(2);
    expect(ruleLines.filter((l) => l.includes("re: /(?<![A-Za-z0-9+/_-]{24})(?:secret|"))).toHaveLength(1);
    expect(ruleLines.filter((l) => l.includes("re: /(?<![A-Za-z0-9+/_.-])([A-Za-z0-9+/_.-]{24,127}(?:secret|"))).toHaveLength(1);
  });

  it("begge reglene har avsluttende lookahead `(?![A-Za-z0-9+/_=-])` og gruppen ligger på verdien (1 for den korte, 2 for langnavn-regelen)", () => {
    for (const line of ruleLines) expect(line).toContain("(?![A-Za-z0-9+/_=-])/gid");
    expect(ruleLines.find((l) => l.includes("{24,127}"))).toContain("group: 2");
    expect(ruleLines.find((l) => !l.includes("{24,127}"))).toContain("group: 1");
  });
});
