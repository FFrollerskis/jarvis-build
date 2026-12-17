import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import * as gatewayApi from "@jarvis/tool-gateway";
import { classCKeyedFingerprint, classCTextFingerprint, createClassCKeyedFingerprinter } from "@jarvis/tool-gateway";

/**
 * WP-AUTH2b fiksrunde 1 (B-F2 = A-M2): det nøklede avtrykket for personopplysninger med lav entropi. Ren test (ingen database, ingen nettverk).
 * Beviser: (1) en angriper som kjenner formatet og hasher HELE kandidatrommet (alle telefonnumre i et område, en navneordbok for e-post og navn) finner ingenting, mens samme angrep finner det gamle, usaltede
 * avtrykket (kontrollen: testen har tenner); (2) samme prosess gir samme avtrykk; (3) to instanser (to nøkler) gir ulike avtrykk; (4) ingen `length` eller annen metadata; (5) nøkkelen kan ikke leses ut.
 */
const SOURCE = readFileSync(fileURLToPath(new URL("../src/class-c-fingerprint.ts", import.meta.url)), "utf8");
const HEX12 = /^[0-9a-f]{12}$/;

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** Alt en angriper uten nøkkelen kan regne ut for en kandidat: det gamle avtrykket, rå SHA-256 (12 og full), og de vanligste «saltene» uten hemmelig nøkkel (feltetikett, JSON-liste, sortert liste). */
function attackerHashes(candidate: string, fields: readonly string[]): string[] {
  const out = [classCTextFingerprint(candidate).sha256_12, sha(candidate).slice(0, 12), sha(JSON.stringify([candidate])).slice(0, 12), sha(`${candidate}\n`).slice(0, 12)];
  for (const field of fields) out.push(sha(`${field}\n${candidate}`).slice(0, 12), sha(`${field}:${candidate}`).slice(0, 12), sha(`${field}${String.fromCharCode(0)}${candidate}`).slice(0, 12), sha(`${field}${String.fromCharCode(0)}s${String.fromCharCode(0)}${JSON.stringify([candidate])}`).slice(0, 12));
  return out;
}

const FIRST = ["alfa", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda", "my", "ny", "xi", "omikron", "pi", "rho", "sigma", "tau", "ypsilon"];
const LAST = ["acer", "birk", "cedar", "dill", "elm", "fir", "gran", "hassel", "iris", "jasmin", "klover", "lind", "mynte", "nype", "oliven", "pil", "rogn", "salvie", "timian", "vier"];

describe("nøklet avtrykk: form", () => {
  it("kun `{hmac_12}` med 12 små heksadesimale tegn: ingen `length`, ingen annen metadata, ingen SHA-256-felt; objektet er frosset", () => {
    for (const fp of [classCKeyedFingerprint.value("contact_phones", "+12025550123"), classCKeyedFingerprint.set("contact_emails", ["a@example.test"]), classCKeyedFingerprint.set("contact_emails", [])]) {
      expect(Object.keys(fp)).toEqual(["hmac_12"]);
      expect(fp.hmac_12).toMatch(HEX12);
      expect(Object.isFrozen(fp)).toBe(true);
      expect(JSON.stringify(fp)).not.toMatch(/length|sha256/);
    }
  });
});

describe("nøklet avtrykk: kan ikke gjettes ved å hashe kandidater (B-F2)", () => {
  it("ALLE 10 000 telefonnumre i et område: ingen kandidat-hash (usaltet, feltetikett, JSON-liste) gir det nøklede avtrykket, mens samme angrep finner det GAMLE avtrykket (kontroll)", () => {
    const space: string[] = [];
    for (let i = 0; i < 10_000; i += 1) space.push(`+1202555${String(i).padStart(4, "0")}`);
    const attack = new Set(space.flatMap((candidate) => attackerHashes(candidate, ["contact_phones", "contact_phone"])));
    expect(attack.size).toBeGreaterThan(40_000); // angrepet er faktisk regnet ut
    for (const target of ["+12025550123", "+12025550199", "+12025550142"]) {
      expect(attack.has(classCTextFingerprint(target).sha256_12), `kontroll: det gamle avtrykket av ${target} MÅ kunne finnes`).toBe(true);
      expect(attack.has(classCKeyedFingerprint.value("contact_phones", target).hmac_12), `${target}: nøklet avtrykk`).toBe(false);
      expect(attack.has(classCKeyedFingerprint.set("contact_phones", [target]).hmac_12), `${target}: nøklet sett`).toBe(false);
    }
  });

  it("e-post og navn fra en ordbok (20 x 20 x tre skrivemåter): ingen kandidat gir det nøklede avtrykket, mens det gamle finnes", () => {
    const emails: string[] = [];
    const names: string[] = [];
    for (const f of FIRST) for (const l of LAST) { emails.push(`${f}.${l}@example.test`, `${f}${l}@example.test`, `${f}_${l}@example.test`); names.push(`${f} ${l}`, `${f[0]!.toUpperCase()}${f.slice(1)} ${l[0]!.toUpperCase()}${l.slice(1)}`); }
    const attack = new Set([...emails, ...names].flatMap((c) => attackerHashes(c, ["contact_emails", "contact_name", "contact_organization"])));
    for (const target of ["alfa.birk@example.test", "tau_pil@example.test", "Alfa Birk", "iota lind"]) {
      expect(attack.has(classCTextFingerprint(target).sha256_12), `kontroll: det gamle avtrykket av ${target}`).toBe(true);
      expect(attack.has(classCKeyedFingerprint.value("contact_emails", target).hmac_12)).toBe(false);
      expect(attack.has(classCKeyedFingerprint.value("contact_name", target).hmac_12)).toBe(false);
      expect(attack.has(classCKeyedFingerprint.set("contact_emails", [target]).hmac_12)).toBe(false);
    }
  });
});

describe("nøklet avtrykk: determinisme innen prosessen, og ulike nøkler gir ulike avtrykk", () => {
  it("samme prosess, samme felt, samme verdi gir samme avtrykk; et SETT er uavhengig av rekkefølge og duplikater; tom liste og `[\"\"]` er ulike", () => {
    const fp = classCKeyedFingerprint;
    expect(fp.value("contact_phones", "+12025550123")).toEqual(fp.value("contact_phones", "+12025550123"));
    expect(fp.set("contact_emails", ["b@example.test", "a@example.test"])).toEqual(fp.set("contact_emails", ["a@example.test", "b@example.test"]));
    expect(fp.set("contact_emails", ["a@example.test", "a@example.test", "b@example.test"])).toEqual(fp.set("contact_emails", ["b@example.test", "a@example.test"]));
    expect(fp.set("contact_emails", ["a@example.test"])).not.toEqual(fp.set("contact_emails", ["a@example.test", "b@example.test"]));
    expect(fp.set("contact_emails", [])).not.toEqual(fp.set("contact_emails", [""]));
    expect(fp.value("contact_name", "x")).not.toEqual(fp.value("contact_name", "y"));
    // normalisering (små bokstaver, E.164, trimming) er KALLERENS ansvar: hjelperen er en ren nøklet hash og foldeer ingenting selv
    expect(fp.value("contact_name", "Alfa")).not.toEqual(fp.value("contact_name", "alfa"));
    expect(fp.set("contact_emails", ["A@example.test"])).not.toEqual(fp.set("contact_emails", ["a@example.test"]));
  });

  it("domeneseparasjon: samme tekst under to feltetiketter gir ulike avtrykk, og `value` og `set` av samme tekst er ulike (en verdi kan aldri forveksles med en liste)", () => {
    const fp = classCKeyedFingerprint;
    expect(fp.value("contact_name", "alfa beta")).not.toEqual(fp.value("contact_organization", "alfa beta"));
    expect(fp.set("contact_emails", ["a@example.test"])).not.toEqual(fp.set("contact_phones", ["a@example.test"]));
    expect(fp.value("contact_emails", JSON.stringify(["a@example.test"]))).not.toEqual(fp.set("contact_emails", ["a@example.test"]));
    // en verdi med linjeskift/komma kan ikke gli over i naboverdien (JSON-koding av sorterte verdier)
    expect(fp.set("contact_emails", ["a,b"])).not.toEqual(fp.set("contact_emails", ["a", "b"]));
    expect(fp.set("contact_emails", ["a\nb"])).not.toEqual(fp.set("contact_emails", ["a", "b"]));
    // grensen mellom etikett, type og tekst er entydig: «a» + «vb» er ikke «av» + «b» (med en tom separator ville begge blitt `avvb`)
    expect(fp.value("a", "vb")).not.toEqual(fp.value("av", "b"));
    expect(fp.value("ab", "c")).not.toEqual(fp.value("a", "bc"));
  });

  it("to instanser (to tilfeldige nøkler) gir ulike avtrykk for samme verdi, og ulik fra den prosessvide; samme eksplisitte nøkkel gir samme avtrykk (kun test), en annen eksplisitt nøkkel et annet", () => {
    const a = createClassCKeyedFingerprinter();
    const b = createClassCKeyedFingerprinter();
    for (const [field, text] of [["contact_phones", "+12025550123"], ["contact_name", "alfa beta"], ["contact_organization", "Syntetisk AS"]] as const) {
      expect(a.value(field, text)).not.toEqual(b.value(field, text));
      expect(a.value(field, text)).not.toEqual(classCKeyedFingerprint.value(field, text));
      expect(a.value(field, text)).toEqual(a.value(field, text));
    }
    const k1 = Buffer.alloc(32, 0x11);
    const k2 = Buffer.alloc(32, 0x22);
    expect(createClassCKeyedFingerprinter(k1).value("contact_name", "x")).toEqual(createClassCKeyedFingerprinter(k1).value("contact_name", "x"));
    expect(createClassCKeyedFingerprinter(k1).value("contact_name", "x")).not.toEqual(createClassCKeyedFingerprinter(k2).value("contact_name", "x"));
    // den prosessvide nøkkelen er ikke en kjent konstant (alt-null, alt-ett, 0x11, 0x22)
    for (const k of [Buffer.alloc(32), Buffer.alloc(32, 0xff), k1, k2]) expect(classCKeyedFingerprint.value("contact_name", "x")).not.toEqual(createClassCKeyedFingerprinter(k).value("contact_name", "x"));
  });
});

describe("nøklet avtrykk: nøkkelhygiene", () => {
  it("nøkkelen kopieres (en senere endring i kallerens buffer påvirker ikke avtrykkene), må være minst 32 byte, og kan ikke leses ut av objektet", () => {
    const key = Buffer.alloc(32, 0xab);
    const fp = createClassCKeyedFingerprinter(key);
    const before = fp.value("contact_name", "alfa beta");
    key.fill(0x01);
    expect(fp.value("contact_name", "alfa beta")).toEqual(before);
    expect(() => createClassCKeyedFingerprinter(Buffer.alloc(31))).toThrow("class_c_fingerprint_key_too_short");
    expect(() => createClassCKeyedFingerprinter(new Uint8Array(0))).toThrow("class_c_fingerprint_key_too_short");
    expect(() => createClassCKeyedFingerprinter(randomBytes(32))).not.toThrow();
    const leaks = [Buffer.alloc(32, 0xab).toString("hex"), Buffer.alloc(32, 0xab).toString("base64"), "abababab"];
    const views = [inspect(fp, { showHidden: true, depth: 8 }), JSON.stringify(fp), String(fp.value), String(fp.set), Object.getOwnPropertyNames(fp).join(","), inspect(classCKeyedFingerprint, { showHidden: true, depth: 8 })];
    for (const view of views) for (const leak of leaks) expect(view.includes(leak), `${leak} i ${view.slice(0, 60)}`).toBe(false);
    expect(Object.isFrozen(fp)).toBe(true);
    expect(Object.keys(fp).sort()).toEqual(["set", "value"]);
  });

  it("feltetiketten er en fast, liten alfabet-streng (aldri brukerdata), og teksten må være en streng: ellers kaster hjelperen (ingen stille avtrykk av noe annet)", () => {
    const fp = classCKeyedFingerprint;
    for (const bad of ["", "Contact", "contact name", "contact-name", "1contact", "x".repeat(33), "contact\u0000x"]) expect(() => fp.value(bad, "x"), JSON.stringify(bad)).toThrow("class_c_fingerprint_field_invalid");
    expect(() => fp.set("Contact_emails", ["x"])).toThrow("class_c_fingerprint_field_invalid");
    expect(() => fp.value("contact_name", 5 as unknown as string)).toThrow("class_c_fingerprint_text_invalid");
    expect(() => fp.value("a", "x")).not.toThrow();
    expect(() => fp.value("a".repeat(32), "x")).not.toThrow();
  });

  it("modulen og pakke-API-et: kun HMAC-SHA-256 fra node:crypto, ingen logging/fil/nett/miljø, og kun de to navnene eksporteres (ingen nøkkel, ingen fabrikk med lagret nøkkel)", () => {
    expect(SOURCE).toMatch(/createHmac\("sha256"/);
    expect(SOURCE).toMatch(/randomBytes\(KEY_BYTES\)/);
    expect(SOURCE).toMatch(/slice\(0, HEX_CHARS\)/);
    // den prosessvide instansen lages UTEN argument (en fersk tilfeldig nøkkel ved modulinnlasting), og nøkkellengden er minst 32 byte
    expect(SOURCE).toMatch(/export const classCKeyedFingerprint: ClassCKeyedFingerprinter = createClassCKeyedFingerprinter\(\);/);
    expect(SOURCE).toMatch(/const KEY_BYTES = 32;/);
    expect(SOURCE).toMatch(/const HEX_CHARS = 12;/);
    for (const forbidden of [/\bconsole\./, /process\.env/, /writeFile|appendFile|createWriteStream/, /\bfetch\(/, /localStorage|sessionStorage/, /export\s+const\s+(secret|key)\b/, /export\s*\{[^}]*\b(secret|key)\b/, /\.digest\("base64/, /createHash/]) expect(SOURCE, String(forbidden)).not.toMatch(forbidden);
    const imports = [...SOURCE.matchAll(/^import .* from "([^"]+)";?$/gm)].map((m) => m[1]);
    expect(imports).toEqual(["node:crypto"]);
    expect(Object.keys(gatewayApi).filter((name) => /keyed/i.test(name)).sort()).toEqual(["classCKeyedFingerprint", "createClassCKeyedFingerprinter"]);
    expect(Object.keys(gatewayApi).filter((name) => /^classC.*Fingerprint/.test(name)).sort()).toEqual(["classCKeyedFingerprint", "classCTextFingerprint"]);
  });
});
