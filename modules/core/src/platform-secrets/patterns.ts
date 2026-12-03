import { TENANT_RUNTIME_SERVICES } from "./types.ts";

/**
 * WP-MC5a: moenstrene som avgjoer hva en metadata-kolonne kan holde. De er SKREVET OM IGJEN ORDRETT i CHECK-constraintene i migrasjon 172/173 (kildestrengene under staar bokstavelig i SQL-filen, og en
 * test feiler hvis de driver). Begge lag avviser dermed det samme: en direkte SQL-innsetting som platform-rollen kan ikke omga kodens regler, og koden gir en tydelig feil foer databasen avviser.
 * Moenstrene er smale med vilje: identifikatorer (ikke fri tekst), korte ord, og ingen enkeltord/segment som er lange nok til aa vaere en token.
 */
const LETTERS = "A-Za-z0-9æøåÆØÅ";

export const PLATFORM_ID_SOURCE = "^(dev|staging|prod|recovery)\\.[a-z][a-z0-9-]{1,62}$";
/** Negativt moenster: en slug uten skille over 20 tegn ligner en token, ikke et navn. */
export const PLATFORM_ID_LONG_RUN_SOURCE = "[a-z0-9]{21,}";
export const DISPLAY_NAME_SOURCE = `^[${LETTERS}][${LETTERS} .,()/_+-]{0,78}[${LETTERS})]$`;
export const PURPOSE_SOURCE = `^[${LETTERS}][${LETTERS} .,()/_+-]{0,158}[${LETTERS}).]$`;
/** Negativt moenster for etikettene: ingen «ord» (tegn uten mellomrom) over 24 tegn. */
export const LONG_WORD_SOURCE = "[^ ]{25,}";
export const VAULT_PATH_SOURCE = "^/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}(/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63})*)?$";
/** Navn (miljoevariabel-/noekkelnavn): maks 64 tegn totalt (fiks-runde 1, A-F2: 101 tegn gav 96 tegn fri kapasitet i segmenter paa 16). */
export const VAULT_KEY_SOURCE = "^[A-Z][A-Z0-9_]{2,63}$";
/** Negativt moenster for noekkel-/referansenavn: ingen segment (mellom `_`) over 16 tegn. */
export const IDENT_LONG_RUN_SOURCE = "[A-Z0-9]{17,}";
/**
 * Negativt moenster for identifikatorer uten ordstruktur (vault-stisegmenter, aktoer-id, kilde, task-/session-id, tjenestenavn, `created_by`/`updated_by`): ingen sammenhengende bokstav-/sifferrad over 24 tegn
 * (fiks-runde 1, A-F2). En UUID med bindestreker (rader paa maks 12) og vanlige korte id-er passerer; en kompakt hex-64, en JWT-del eller en lang bokstavrad gjoer ikke.
 */
export const ID_LONG_RUN_SOURCE = "[A-Za-z0-9]{25,}";
export const SERVICE_SOURCE = "^[a-z][a-z0-9-]{1,40}$";
export const TENANT_RUNTIME_SERVICE_SOURCE = `^(${TENANT_RUNTIME_SERVICES.join("|")})$`;
export const PLATFORM_ACTOR_SOURCE = "^(person|system|service):[A-Za-z0-9_.-]{1,80}$";
/** En kanonisk UUID er en identifikator, ikke en hemmelighet: unntatt verdi-skanningen i id-lignende felt (aktoer-id, task-id, session-id). */
export const UUID_SOURCE = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

export const PLATFORM_ID_RE = new RegExp(PLATFORM_ID_SOURCE);
export const PLATFORM_ID_LONG_RUN_RE = new RegExp(PLATFORM_ID_LONG_RUN_SOURCE);
export const DISPLAY_NAME_RE = new RegExp(DISPLAY_NAME_SOURCE);
export const PURPOSE_RE = new RegExp(PURPOSE_SOURCE);
export const LONG_WORD_RE = new RegExp(LONG_WORD_SOURCE);
export const VAULT_PATH_RE = new RegExp(VAULT_PATH_SOURCE);
export const VAULT_KEY_RE = new RegExp(VAULT_KEY_SOURCE);
export const IDENT_LONG_RUN_RE = new RegExp(IDENT_LONG_RUN_SOURCE);
export const ID_LONG_RUN_RE = new RegExp(ID_LONG_RUN_SOURCE);
export const SERVICE_RE = new RegExp(SERVICE_SOURCE);
export const TENANT_RUNTIME_SERVICE_RE = new RegExp(TENANT_RUNTIME_SERVICE_SOURCE);
export const PLATFORM_ACTOR_RE = new RegExp(PLATFORM_ACTOR_SOURCE);
export const UUID_RE = new RegExp(UUID_SOURCE);

/** Revisjonskolonnene (173). */
export const ACTOR_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;
export const SOURCE_RE = /^[a-z][a-z0-9_.-]{1,40}$/;
export const CORRELATION_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
export const REASON_CODE_RE = /^[a-z][a-z0-9_]{1,40}$/;

/** Dagens lengde i ms. Rotasjon regnes i hele UTC-doegn (ingen sommertid). */
export const DAY_MS = 86_400_000;
