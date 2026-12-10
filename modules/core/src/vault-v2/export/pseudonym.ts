import { createHmac } from "node:crypto";
import type { PseudonymKind } from "./allowlist.ts";

/**
 * WP-MC5b (K7): deterministisk pseudonymisering med et SALTET, FORKASTET HMAC per eksport. Samme (type, verdi) gir samme pseudonym i HELE eksporten (relasjoner mellom tabeller holder), men saltet er 32 tilfeldige byte per kjøring som aldri skrives noe sted
 * (hverken i filen, revisjonen, loggen eller på disk) og nullstilles når eksporten er ferdig (`destroy`): uten saltet kan ingen koble et pseudonym tilbake til en verdi, ikke engang ved å gjette (HMAC, ikke en ren hash), og to eksporter av samme tenant er ikke koblbare.
 * Hvert pseudonym har et fast, SYNTETISK format som aldri kan være en ekte verdi (e-post på `example.invalid`, telefon med landskode 0, organisasjonsnummer og kontonummer som starter med nuller): importen og skanneren kjenner dem igjen og godtar KUN dem.
 * To ulike verdier med samme pseudonym (en kollisjon i de avkortede bitene) feller hele eksporten (`pseudonym_collision`): ingen to personer kan slås sammen i stillhet.
 */
interface Format {
  readonly make: (hex: string) => string;
  readonly re: RegExp;
}

const digits = (hex: string, count: number): string => (BigInt(`0x${hex.slice(0, 12)}`) % 10n ** BigInt(count)).toString().padStart(count, "0");

export const PSEUDONYM_FORMATS: Readonly<Record<PseudonymKind, Format>> = Object.freeze({
  tenant_id: { make: (h) => `tenant-x${h.slice(0, 12)}`, re: /^tenant-x[0-9a-f]{12}$/ },
  person_id: { make: (h) => `person-x${h.slice(0, 12)}`, re: /^person-x[0-9a-f]{12}$/ },
  entity_id: { make: (h) => `ent-x${h.slice(0, 12)}`, re: /^ent-x[0-9a-f]{12}$/ },
  org_name: { make: (h) => `Org ${h.slice(0, 8)}`, re: /^Org [0-9a-f]{8}$/ },
  person_name: { make: (h) => `Person ${h.slice(0, 8)}`, re: /^Person [0-9a-f]{8}$/ },
  unit_name: { make: (h) => `Enhet ${h.slice(0, 8)}`, re: /^Enhet [0-9a-f]{8}$/ },
  // landskode 0 finnes ikke: ingen ekte telefon kan ha dette formatet
  email: { make: (h) => `u${h.slice(0, 12)}@example.invalid`, re: /^u[0-9a-f]{12}@example\.invalid$/ },
  phone: { make: (h) => `+0${digits(h, 10)}`, re: /^\+0\d{10}$/ },
  // norske organisasjonsnumre starter ikke med 0; kontonumre ikke med 00000
  org_number: { make: (h) => `0${digits(h, 8)}`, re: /^0\d{8}$/ },
  account_number: { make: (h) => `00000${digits(h, 6)}`, re: /^00000\d{6}$/ }
});

/** Er verdien et SYNTETISK pseudonym av denne typen (formatet, ikke at det faktisk er laget av denne kjøringen)? */
export function isSyntheticPseudonym(kind: PseudonymKind, value: unknown): boolean {
  return typeof value === "string" && PSEUDONYM_FORMATS[kind].re.test(value);
}

export class PseudonymCollisionError extends Error {
  constructor(readonly kind: PseudonymKind) {
    super(`pseudonym_collision:${kind}`);
    this.name = "PseudonymCollisionError";
  }
}

const defaultDigest = (key: Buffer, kind: string, value: string): string => createHmac("sha256", key).update(kind).update("\0").update(value).digest("hex");

export class Pseudonymizer {
  #key: Buffer | null;
  readonly #digest: (key: Buffer, kind: string, value: string) => string;
  /** pseudonym -> HMAC-et av hele verdien (aldri selve verdien): to ulike verdier med samme pseudonym oppdages uten å huske ekte verdier. */
  readonly #seen = new Map<string, string>();

  /**
   * Saltet kopieres inn og nullstilles ved `destroy`; kallerens egen buffer nullstilles også av kallerens `finally`. Minst 32 byte (256 bit). `options.digest` er en SØM FOR TESTER (tvinge en kollisjon); produksjonskoden oppgir den aldri
   * (en strukturell vakt sjekker at ingen produksjonsfil gjør det).
   */
  constructor(salt: Uint8Array, options: { digest?: (key: Buffer, kind: string, value: string) => string } = {}) {
    if (!(salt instanceof Uint8Array) || salt.length < 32) throw new RangeError("pseudonym_salt_too_short");
    this.#key = Buffer.from(salt);
    this.#digest = options.digest ?? defaultDigest;
  }

  get destroyed(): boolean {
    return this.#key === null;
  }

  make(kind: PseudonymKind, value: string): string {
    const key = this.#key;
    if (key === null) throw new Error("pseudonymizer_destroyed");
    if (typeof value !== "string" || value.length === 0) throw new TypeError("pseudonym_value_invalid");
    const full = this.#digest(key, kind, value);
    const pseudonym = PSEUDONYM_FORMATS[kind].make(full);
    const previous = this.#seen.get(`${kind}\0${pseudonym}`);
    if (previous !== undefined && previous !== full) throw new PseudonymCollisionError(kind);
    this.#seen.set(`${kind}\0${pseudonym}`, full);
    return pseudonym;
  }

  /** Nullstiller nøkkelen og glemmer alt: etter dette kan ingenting lenger lages eller kobles. Idempotent. */
  destroy(): void {
    if (this.#key !== null) this.#key.fill(0);
    this.#key = null;
    this.#seen.clear();
  }
}
