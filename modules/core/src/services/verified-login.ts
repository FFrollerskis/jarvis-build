import { inspect } from "node:util";
import type { IdpAuthStrength } from "@jarvis/contracts";

/**
 * WP-MC1a K6: `VerifiedLogin` - den INTERNE, kortlevde verdien en vellykket OIDC-callback gir. Den er KONTRAKTEN mot MC3 (org-sesjoner), som senere kan gjøre den om til en sesjon. MC1a utsteder ALDRI en sesjon, et
 * grant, en cookie eller et token med verktøy-/DB-autoritet av den (`DEFERRED`: sesjonsutstedelse = MC3).
 *
 * KONTRAKTEN (nøyaktig):
 *  - Den lages kun av `OidcLoginService` etter at id_token er verifisert, koblingen (issuer, subject) -> person er funnet og personen fortsatt har medlemskap i koblingens tenant, og `oidc_login_verified` er revidert.
 *  - Innholdet er `VerifiedLoginData`: person, tenant (der koblingen ble autorisert), kobling, utsteder, en HASHET subject-referanse (aldri rå subject), autentiseringsstyrke (aldri sterkere enn `active`), `acr`/`amr`, `auth_time`.
 *    Den bærer INGEN roller, grupper, organisasjons-claims, e-post eller tokens - og ingen autoritet: hva personen KAN avgjøres av Jarvis' medlemskap, ikke av denne verdien.
 *  - KORTLEVD: utløper `VERIFIED_LOGIN_TTL_MS` (60 s) etter utstedelsen, målt mot klokken som ble BUNDET ved utstedelsen (tjenestens egen; forbrukeren oppgir aldri tiden, A-LOW-5). ENKELTBRUK: `consumeVerifiedLogin` gir innholdet
 *    nøyaktig én gang. En utløpt, brukt eller annet steds fra laget verdi avvises (`VerifiedLoginError`).
 *  - IKKE SERIALISERBAR: innholdet ligger i et modul-privat `WeakMap` og er ikke en egenskap på verdien; `JSON.stringify` gir `{"sealed":true}` og `util.inspect` viser ingenting. Verdien kan ikke sendes til en klient ved et uhell.
 *  - Den er ikke en sikkerhetsgrense mot kode i SAMME prosess med samme rettigheter (ingen JS-verdi er det); en kildevakt (`wpmc1a-verified-login-guard`) sikrer at kun `OidcLoginService` lager den.
 *  - En `VerifiedLogin` kan aldri tilfredsstille step-up eller klasse D: `auth_strength` er aldri `signed` (typen har ikke verdien), og step-up krever en enhetssignert økt.
 */
export const VERIFIED_LOGIN_TTL_MS = 60_000;

export interface VerifiedLoginData {
  person_id: string;
  /** Tenanten koblingen ble autorisert i (revisjonsraden `oidc_login_verified` ligger her). */
  tenant_id: string;
  link_id: string;
  issuer: string;
  /** SHA-256-basert referanse til (issuer, subject): aldri det rå subject. */
  subject_ref: string;
  auth_strength: IdpAuthStrength;
  acr?: string;
  amr?: readonly string[];
  auth_time?: number;
  attempt_id: string;
  verified_at_ms: number;
  expires_at_ms: number;
}

declare const sealedBrand: unique symbol;
export interface VerifiedLogin {
  readonly [sealedBrand]: true;
  readonly expires_at_ms: number;
  toJSON(): { sealed: true };
}

export type VerifiedLoginFailure = "not_issued_here" | "expired" | "already_consumed";

export class VerifiedLoginError extends Error {
  constructor(readonly reason: VerifiedLoginFailure) {
    super(`verified_login_${reason}`);
    this.name = "VerifiedLoginError";
  }
}

/** `now` er KLOKKEN som ble bundet ved utstedelsen (tjenestens egen, injiserte klokke): forbrukeren oppgir aldri tiden (A-LOW-5). */
const registry = new WeakMap<object, { data: Readonly<VerifiedLoginData>; consumed: boolean; now: () => number }>();

/** Kun for `OidcLoginService` (kildevakt). Klokken er OBLIGATORISK (ingen standardverdi) og bindes til verdien: utløpet avgjøres alltid av den, aldri av en tid fra den som forbruker verdien. */
export function sealVerifiedLogin(data: VerifiedLoginData, now: () => number): VerifiedLogin {
  const sealed = Object.freeze({
    expires_at_ms: data.expires_at_ms,
    toJSON: (): { sealed: true } => ({ sealed: true }),
    [inspect.custom]: (): string => "[VerifiedLogin: sealed]"
  });
  registry.set(sealed, { data: Object.freeze({ ...data, ...(data.amr !== undefined ? { amr: Object.freeze([...data.amr]) } : {}) }), consumed: false, now });
  return sealed as unknown as VerifiedLogin;
}

/**
 * Gir innholdet nøyaktig én gang, innenfor TTL. Kaster `VerifiedLoginError` ellers (og en avvist verdi forbrukes ikke ved `not_issued_here`/`expired`; en brukt forblir brukt). INGEN tidsparameter (A-LOW-5): en kaller kunne
 * ellers sendt en gammel tid og omgått utløpet; klokken er den som ble bundet ved utstedelsen.
 */
export function consumeVerifiedLogin(login: VerifiedLogin): Readonly<VerifiedLoginData> {
  const entry = typeof login === "object" && login !== null ? registry.get(login) : undefined;
  if (entry === undefined) throw new VerifiedLoginError("not_issued_here");
  if (entry.consumed) throw new VerifiedLoginError("already_consumed");
  if (entry.now() >= entry.data.expires_at_ms) throw new VerifiedLoginError("expired");
  entry.consumed = true;
  return entry.data;
}
