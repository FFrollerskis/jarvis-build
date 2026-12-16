/**
 * WP-AUTH2b fiksrunde 1 (B-F2 = A-M2): NØKLET avtrykk for personopplysninger med lav entropi (telefon, e-post, navn, organisasjon) i klasse C-bevis.
 *
 * PROBLEMET: det vanlige klasse C-avtrykket (`textFingerprint` = SHA-256, første 12 hex, pluss lengde) er USALTET. Revisjonsraden og ledgeren kan ikke slettes, og et telefonnummer (ca. 10^8 til 10^10 kandidater) eller en
 * e-postadresse (ordbok) kan finnes igjen ved å hashe alle kandidater og sammenligne. 12 hex (48 bit) er langt mer enn nok til å kjenne igjen riktig kandidat når rommet er lite, og `length` krymper rommet ytterligere.
 *
 * LØSNINGEN: HMAC-SHA-256 med en tilfeldig 32-byte nøkkel som lages ÉN gang når prosessen starter og aldri forlater denne modulen (lukning, ikke lagret, ikke logget, ikke eksportert, ikke i miljøvariabler). Uten nøkkelen kan
 * ingen regne ut avtrykket, så en kandidatliste gir ingenting. Kun 12 hex og INGEN `length`. Feltetiketten (`contact_phones` osv.) er med i HMAC-en (domeneseparasjon), så samme tekst i to felt gir ulike avtrykk.
 *
 * HVA DET GIR: (1) avtrykkene kan sammenlignes INNENFOR én klasse C-kjøring (preflight, mutasjon og readback skjer i samme `ToolGateway.execute()`-kall, i samme prosess, med ÉN `ClassCRun` fra ÉN `begin()`), så «uendret» og
 * «har oppgitt verdi» kan fortsatt bevises; (2) det lagrede avtrykket er verdiløst for en angriper som kun har revisjonsraden.
 * HVA DET IKKE GIR: avtrykket er IKKE reproduserbart på tvers av prosesser (ny nøkkel etter omstart): lagrede avtrykk fra to ulike kjøringer kan ikke sammenlignes med hverandre, og det finnes ingen kode som gjør det
 * (`reconcile()` returnerer kun lagrede rader til eieren). Det er heller ikke kryptering: det kan ikke dekodes, men heller ikke brukes til å søke i revisjonen etter en kjent verdi. Dette er et valg, ikke en mangel.
 *
 * For personopplysninger med lav entropi OG filnavn (F-7: Drive-filnavn bærer ofte person-/firmanavn; samme avtrykker med fast etikett `drive_file_name`). Tittelen/kommentarteksten i GitHub-adapteren og Vercel-sammendraget beholder
 * `textFingerprint` (utsatt, DEFERRED; se inventaret i vakttesten `wpauth2b-fix1-fingerprint-guard.test.ts`, som tvinger valget). Business-adapterne har INGEN tittelavtrykk i bevis (F-7).
 */
import { createHmac, randomBytes } from "node:crypto";

/** Avtrykket i bevis: kun 12 hex, ingen lengde, ingen annen metadata. Navnet sier at det er nøklet (ikke SHA-256 av teksten). */
export interface ClassCKeyedFingerprint {
  readonly hmac_12: string;
}

export interface ClassCKeyedFingerprinter {
  /** Avtrykk av én verdi (normalisert av kalleren) under feltetiketten `field`. */
  readonly value: (field: string, text: string) => ClassCKeyedFingerprint;
  /** Avtrykk av et SETT av verdier: duplikater fjernes, rekkefølgen er uten betydning. En tom liste har sitt eget avtrykk. */
  readonly set: (field: string, values: readonly string[]) => ClassCKeyedFingerprint;
}

const FIELD_LABEL = /^[a-z][a-z0-9_]{0,31}$/;
const KEY_BYTES = 32;
const HEX_CHARS = 12;
const NUL = String.fromCharCode(0);

/**
 * Lager en avtrykker med egen nøkkel. UTEN argument: en fersk tilfeldig 32-byte nøkkel (slik den prosessvide `classCKeyedFingerprint` lages). Nøkkelen kopieres (senere endringer i kallerens buffer påvirker ikke avtrykkene)
 * og er kun tilgjengelig inne i lukningen. Et eksplisitt `key` finnes KUN for tester (deterministiske avtrykk, og bevis for at to ulike nøkler gir ulike avtrykk); produksjonskode skal bruke `classCKeyedFingerprint`.
 */
export function createClassCKeyedFingerprinter(key?: Uint8Array): ClassCKeyedFingerprinter {
  const secret = Buffer.from(key ?? randomBytes(KEY_BYTES));
  if (secret.length < KEY_BYTES) throw new Error("class_c_fingerprint_key_too_short");
  const mac = (field: string, kind: "v" | "s", payload: string): ClassCKeyedFingerprint => {
    if (typeof field !== "string" || !FIELD_LABEL.test(field)) throw new Error("class_c_fingerprint_field_invalid");
    if (typeof payload !== "string") throw new Error("class_c_fingerprint_text_invalid");
    return Object.freeze({ hmac_12: createHmac("sha256", secret).update(`${field}${NUL}${kind}${NUL}${payload}`, "utf8").digest("hex").slice(0, HEX_CHARS) });
  };
  return Object.freeze({
    value: (field: string, text: string): ClassCKeyedFingerprint => mac(field, "v", text),
    // JSON-kodingen av den sorterte listen er entydig (en verdi med linjeskift eller komma kan aldri gli over i naboverdien).
    set: (field: string, values: readonly string[]): ClassCKeyedFingerprint => mac(field, "s", JSON.stringify([...new Set(values)].sort()))
  });
}

/** Den prosessvide avtrykkeren (ny tilfeldig nøkkel ved hver prosessstart). Adaptere bruker denne, aldri en egen instans. */
export const classCKeyedFingerprint: ClassCKeyedFingerprinter = createClassCKeyedFingerprinter();
